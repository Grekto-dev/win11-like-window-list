// Thumbnail flyout shown above a taskbar button (Windows 11 "preview cards").
const { Clutter, St, Pango, Meta, Cinnamon } = imports.gi;
const Main = imports.ui.main;
const WindowUtils = imports.misc.windowUtils;

const { Timer, appIcon } = require('./util');
const { tr } = require('./i18n');
const { SnapGroups } = require('./snapGroups');
const { placeNear, preferredSize, monitorRect, revealFromPanel } = require('./popup');

const EASE_OUT = Clutter.AnimationMode.EASE_OUT_QUAD;
const CLOSE_DELAY = 300;     // ms between leaving button/flyout and closing
const CARD_W = 216;          // card width, preview is CARD_W - 16
const PREVIEW_W = 200;
const PREVIEW_MAX_H = 150;
const LIST_ROW_W = 260;

class Flyout {
    constructor(applet) {
        this.applet = applet;
        this.actor = null;
        this.button = null;
        this.sticky = false;
        this.listMode = false;
        this._cards = new Map();   // MetaWindow -> {card, label}
        this._groupCards = [];     // [{card, label, group}] snap group cards, shown before the windows
        this._groupSig = '';
        this._titleIds = new Map(); // MetaWindow -> id of its notify::title handler (only while shown)
        this._closeTimer = new Timer();
        this._peekTimer = new Timer();      // delay before the first peek
        this._peekEndTimer = new Timer();   // grace period while the pointer crosses between cards
        this._peekClone = null;
        this._peekWindow = null;
        this._peeking = false;
        this._peekIsolated = true;          // mode of the peek in progress
        this._hidden = [];                  // [windowActor, original opacity] hidden during a peek
        this._clones = new Set();           // every peek clone we created (crossfades overlap)
        this._captureId = 0;
        this._grabbed = false;
    }

    get isOpen() {
        return this.actor !== null;
    }

    // ------------------------------------------------------------------ opening

    open(button, sticky) {
        if (!button || button.windows.length === 0) return;
        this._closeTimer.clear();
        const switching = this.isOpen;
        const unchanged = switching && this.button === button && this._showsWindowsOf(button);
        if (sticky) this.sticky = true;
        this.button = button;

        if (!this.actor) {
            this.actor = new St.BoxLayout({
                style_class: 'win11-tb-flyout',
                reactive: true,
                track_hover: true,
            });
            this.actor.connect('enter-event', () => {
                this._closeTimer.clear();
                return Clutter.EVENT_PROPAGATE;
            });
            this.actor.connect('leave-event', () => {
                this.scheduleClose();
                return Clutter.EVENT_PROPAGATE;
            });
            Main.layoutManager.addChrome(this.actor);
            this.actor.opacity = 0;
        }

        if (!unchanged) {
            this._rebuild();
            this._reposition();
        }

        if (!switching) {
            // Slides up from under the panel (≈ 250 ms, strong ease-out), clipped by the panel edge.
            revealFromPanel(this.applet, this.actor, 250, Clutter.AnimationMode.EASE_OUT_QUINT);
        } else {
            this.actor.opacity = 255;
        }
        if (this.sticky) this._armOutside();
    }

    // Window list of the current button changed (open/close/title...).
    sync() {
        if (!this.isOpen) return;
        if (!this.button || this.button.destroyed || this.button.windows.length === 0) {
            this.close(true);
            return;
        }
        if (this._showsWindowsOf(this.button)) return;      // same cards: rebuilding would only cost
        this._rebuild();
        this._reposition();
    }

    _clearCards() {
        this._titleIds.forEach((id, w) => {
            try {
                w.disconnect(id);
            } catch (e) { /* window already gone */ }
        });
        this._titleIds.clear();
        this._cards.clear();
        this._groupCards = [];
        this._groupSig = '';
    }

    // Snap groups (Windows 11) with a window of this button.
    _groupsOf(button) {
        return this.applet.snapGroups ? this.applet.snapGroups.groupsFor(button.windows) : [];
    }

    // The cards must be rebuilt now (a setting that changes how they look was changed).
    rebuildNow() {
        if (!this.isOpen || !this.button || this.button.destroyed || this.button.windows.length === 0) return;
        this._rebuild();
        this._reposition();
    }

    // Are the cards on screen exactly the windows of this button, in order?
    _showsWindowsOf(button) {
        const ws = button.windows;
        if (this._cards.size !== ws.length) return false;
        let i = 0;
        for (const w of this._cards.keys()) {
            if (w !== ws[i++]) return false;
        }
        return SnapGroups.signature(this._groupsOf(button)) === this._groupSig;
    }

    updateTitle(metaWindow) {
        const entry = this._cards.get(metaWindow);
        if (entry) entry.label.set_text(metaWindow.get_title() || '');
        this._groupCards.forEach(g => {
            if (g.group.windows.includes(metaWindow)) g.label.set_text(this._groupTitle(g.group));
        });
    }

    // ------------------------------------------------------------------ closing

    scheduleClose() {
        if (this.sticky || !this.isOpen) return;
        this._closeTimer.set(CLOSE_DELAY, () => this.close());
    }

    cancelClose() {
        this._closeTimer.clear();
    }

    close(immediate) {
        this._closeTimer.clear();
        this._peekTimer.clear();
        this._peekEndTimer.clear();
        this._endPeek();
        this._disarmOutside();
        this.sticky = false;
        this.button = null;
        this._clearCards();

        const actor = this.actor;
        this.actor = null;
        if (!actor) return;
        actor.remove_all_transitions();
        const done = () => {
            Main.layoutManager.removeChrome(actor);
            actor.destroy();
        };
        if (immediate || !this.applet.animCards) {
            done();
        } else {
            actor.set_reactive(false);
            actor.ease({ opacity: 0, duration: 50, mode: EASE_OUT, onComplete: done });
        }
    }

    destroy() {
        this.close(true);
    }

    // ---------------------------------------------------------------- building

    _rebuild() {
        const btn = this.button;
        const m = this.applet.metrics;
        const windows = btn.windows.slice();
        const groups = this._groupsOf(btn);
        const mon = monitorRect(btn.actor);
        const perRow = Math.max(1, Math.floor((mon.width - 2 * m.px(8)) / m.px(CARD_W)));
        const wasList = this.listMode;
        this.listMode = windows.length + groups.length > perRow || !this.applet.showPreviews;

        this._endPeek();
        this._clearCards();
        this.actor.destroy_all_children();
        this.actor.set_vertical(this.listMode);
        if (wasList !== this.listMode) this.actor.remove_style_class_name('win11-tb-flyout-list');
        if (this.listMode) this.actor.add_style_class_name('win11-tb-flyout-list');

        // Windows 11 puts the snap group card(s) first, then the app's own windows.
        groups.forEach(g => {
            g.windows = g.members.map(mem => mem.window);
            const entry = this.listMode ? this._makeGroupRow(g) : this._makeGroupCard(g);
            this.actor.add_child(entry.card);
            this._groupCards.push(entry);
        });
        this._groupSig = SnapGroups.signature(groups);

        windows.forEach(w => {
            const entry = this.listMode ? this._makeRow(w) : this._makeCard(w);
            this.actor.add_child(entry.card);
            this._cards.set(w, entry);
            // Titles change constantly (terminals, browsers); only the windows on screen are followed.
            this._titleIds.set(w, w.connect('notify::title', () => this.updateTitle(w)));
        });
    }

    _makeIcon(size) {
        return appIcon(this.button.app, size);
    }

    // Built from the cheapest actors that do the job (a St widget costs ≈ 0.4-1 ms to add, a Clutter
    // actor ≈ 0.02 ms): the header is a plain box, the app icon a texture and the close button one
    // reactive St.Icon, so a card needs 4 St widgets instead of 8.
    _makeHeader(w, closeBtnOpacity) {
        const m = this.applet.metrics;
        const header = new Clutter.Actor({
            layout_manager: new Clutter.BoxLayout({ spacing: m.px(8) }),
            x_expand: true,
        });
        header.set_height(m.px(24));
        const icon = this._makeIcon(m.px(16));
        icon.set_y_align(Clutter.ActorAlign.CENTER);
        header.add_child(icon);

        // Title: a bare Clutter.Text (an St.Label would cost ≈ 1 ms of style resolution per card).
        const font = St.ThemeContext.get_for_stage(global.stage).get_font().copy();
        font.set_absolute_size(m.px(13) * Pango.SCALE);
        const label = new Clutter.Text({
            text: w.get_title() || '',
            font_description: font,
            color: new Clutter.Color({ red: 255, green: 255, blue: 255, alpha: 242 }),
            ellipsize: Pango.EllipsizeMode.END,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(label);

        const close = new St.Icon({
            style_class: 'win11-tb-card-close',
            icon_name: 'window-close-symbolic',
            icon_size: m.px(16),
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: closeBtnOpacity,
        });
        close.connect('button-release-event', (a, event) => {
            if (event.get_button() === 1) w.delete(global.get_current_time());
            return Clutter.EVENT_STOP;
        });
        header.add_child(close);
        return { header, label, close };
    }

    _wireCard(card, w, close, always) {
        card.connect('button-release-event', (actor, event) => {
            if (close.contains(event.get_source())) return Clutter.EVENT_PROPAGATE;
            const b = event.get_button();
            if (b === 1) {
                this.applet.activateWindow(w);
                this.close();
            } else if (b === 2) {
                w.delete(global.get_current_time());
            }
            return Clutter.EVENT_STOP;
        });
        card.connect('notify::hover', () => {
            if (!always) close.opacity = card.hover ? 255 : 0;
            this._onCardHover(w, card.hover);
        });
    }

    _makeCard(w) {
        const m = this.applet.metrics;
        const card = new St.BoxLayout({
            style_class: 'win11-tb-card',
            vertical: true,
            reactive: true,
            track_hover: true,
        });
        card.set_width(m.px(CARD_W));
        const { header, label, close } = this._makeHeader(w, 0);
        card.add_child(header);

        const preview = new Clutter.Actor({ x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.START });
        const winActor = w.get_compositor_private();
        const maxW = m.px(PREVIEW_W);
        const maxH = m.px(PREVIEW_MAX_H);
        let pw = maxW;
        let ph = Math.round(maxW * 9 / 16);
        if (winActor) {
            const [aw, ah] = winActor.get_size();
            if (aw > 0 && ah > 0) {
                const s = Math.min(maxW / aw, maxH / ah);
                pw = Math.max(1, Math.round(aw * s));
                ph = Math.max(1, Math.round(ah * s));
            }
            const clone = WindowUtils.getCloneOrContent(winActor, pw, ph);
            if (clone) {
                clone.set_position(Math.round((maxW - pw) / 2), 0);
                preview.add_child(clone);
            }
        }
        preview.set_size(maxW, ph);
        card.add_child(preview);

        this._wireCard(card, w, close, false);
        return { card, label };
    }

    // Compact row used when there are too many windows for the preview cards.
    _makeRow(w) {
        const m = this.applet.metrics;
        const card = new St.BoxLayout({
            style_class: 'win11-tb-card win11-tb-row',
            reactive: true,
            track_hover: true,
        });
        card.set_width(m.px(LIST_ROW_W));
        const { header, label, close } = this._makeHeader(w, 0);
        header.x_expand = true;
        card.add_child(header);
        this._wireCard(card, w, close, false);
        return { card, label };
    }

    // ------------------------------------------------------------ snap groups
    // Measured in the VM: header = the members' icons in placement order and "Grupo | <titles>", the
    // most recently used window first; preview = the monitor in miniature (wallpaper + the members where
    // they are). Clicking brings the whole group back; resting on it peeks all of its windows.

    _groupTitle(g) {
        const titles = g.windows.slice()
            .sort((a, b) => b.get_user_time() - a.get_user_time())
            .map(w => w.get_title() || '');
        const last = titles.pop();
        const list = titles.length ? titles.join(', ') + ' ' + tr('and') + ' ' + last : last;
        return tr('group') + ' | ' + list;
    }

    _makeGroupHeader(g) {
        const m = this.applet.metrics;
        const header = new Clutter.Actor({
            layout_manager: new Clutter.BoxLayout({ spacing: m.px(8) }),
            x_expand: true,
        });
        header.set_height(m.px(24));
        const icons = new Clutter.Actor({ layout_manager: new Clutter.BoxLayout({ spacing: m.px(4) }) });
        g.windows.slice(0, 4).forEach(w => {
            const icon = appIcon(this.applet.tracker.get_window_app(w), m.px(16));
            icon.set_y_align(Clutter.ActorAlign.CENTER);
            icons.add_child(icon);
        });
        icons.set_y_align(Clutter.ActorAlign.CENTER);
        header.add_child(icons);

        const font = St.ThemeContext.get_for_stage(global.stage).get_font().copy();
        font.set_absolute_size(m.px(13) * Pango.SCALE);
        const label = new Clutter.Text({
            text: this._groupTitle(g),
            font_description: font,
            color: new Clutter.Color({ red: 255, green: 255, blue: 255, alpha: 242 }),
            ellipsize: Pango.EllipsizeMode.END,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(label);
        return { header, label };
    }

    // The monitor of the group in miniature: its wallpaper and each member at its place.
    _makeGroupPreview(g) {
        const m = this.applet.metrics;
        const maxW = m.px(PREVIEW_W);
        const maxH = m.px(PREVIEW_MAX_H);
        const monIdx = g.windows[0].get_monitor();
        const mon = Main.layoutManager.monitors[monIdx] || { x: g.wa[0], y: g.wa[1], width: g.wa[2], height: g.wa[3] };
        const s = Math.min(maxW / mon.width, maxH / mon.height);
        const pw = Math.max(1, Math.round(mon.width * s));
        const ph = Math.max(1, Math.round(mon.height * s));

        const desk = new Clutter.Actor({ clip_to_allocation: true });
        desk.set_size(pw, ph);
        desk.set_position(Math.round((maxW - pw) / 2), 0);
        const bgSource = global.background_actor;
        if (bgSource) {
            const [bw, bh] = bgSource.get_size();
            const bg = new Clutter.Clone({ source: bgSource });
            bg.set_size(Math.round(bw * s), Math.round(bh * s));
            bg.set_position(Math.round(-mon.x * s), Math.round(-mon.y * s));
            desk.add_child(bg);
        }
        // Bottom-most first, so overlaps look like the screen.
        const order = g.windows.slice().sort((a, b) => a.get_user_time() - b.get_user_time());
        order.forEach(w => {
            const actor = w.get_compositor_private();
            if (!actor) return;
            const r = w.get_buffer_rect();
            const [aw, ah] = actor.get_size();
            const cw = Math.max(1, Math.round(aw * s));
            const ch = Math.max(1, Math.round(ah * s));
            const clone = WindowUtils.getCloneOrContent(actor, cw, ch);
            if (!clone) return;
            clone.set_size(cw, ch);
            clone.set_position(Math.round((r.x - mon.x) * s), Math.round((r.y - mon.y) * s));
            desk.add_child(clone);
        });

        const preview = new Clutter.Actor({ x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.START });
        preview.set_size(maxW, ph);
        preview.add_child(desk);
        return preview;
    }

    _wireGroupCard(card, g) {
        card.connect('button-release-event', (actor, event) => {
            if (event.get_button() === 1) {
                this._activateGroup(g);
                this.close();
            }
            return Clutter.EVENT_STOP;
        });
        card.connect('notify::hover', () => this._onCardHover(g.windows, card.hover));
    }

    // Brings every member back (restoring minimized ones) and focuses the one of this button's app.
    _activateGroup(g) {
        const mine = this.button ? this.button.windows : [];
        const focus = g.windows.find(w => mine.includes(w)) || g.windows[0];
        g.windows.forEach(w => {
            if (w === focus) return;
            if (w.minimized) w.unminimize();
            w.raise();
        });
        this.applet.activateWindow(focus);
    }

    _makeGroupCard(g) {
        const m = this.applet.metrics;
        const card = new St.BoxLayout({
            style_class: 'win11-tb-card win11-tb-group-card',
            vertical: true,
            reactive: true,
            track_hover: true,
        });
        card.set_width(m.px(CARD_W));
        const { header, label } = this._makeGroupHeader(g);
        card.add_child(header);
        card.add_child(this._makeGroupPreview(g));
        this._wireGroupCard(card, g);
        return { card, label, group: g };
    }

    _makeGroupRow(g) {
        const m = this.applet.metrics;
        const card = new St.BoxLayout({
            style_class: 'win11-tb-card win11-tb-row win11-tb-group-card',
            reactive: true,
            track_hover: true,
        });
        card.set_width(m.px(LIST_ROW_W));
        const { header, label } = this._makeGroupHeader(g);
        header.x_expand = true;
        card.add_child(header);
        this._wireGroupCard(card, g);
        return { card, label, group: g };
    }

    _reposition() {
        const m = this.applet.metrics;
        const btn = this.button;
        if (!btn || !this.actor) return;
        const [w, h] = preferredSize(this.actor);
        const [x, y] = placeNear(this.applet, btn.actor, w, h, m.px(13));
        this.actor.set_position(x, y);
    }

    // Where a dragged item (coming from another program, so without Clutter hover events) is: over one of
    // the cards -> { card, window }; over the flyout but not a card -> { inside: true }; else null.
    hitTest(x, y) {
        if (!this.actor) return null;
        const inside = a => {
            const [ax, ay] = a.get_transformed_position();
            const [aw, ah] = a.get_transformed_size();
            return x >= ax && x < ax + aw && y >= ay && y < ay + ah;
        };
        if (!inside(this.actor)) return null;
        for (const [w, entry] of this._cards) {
            if (inside(entry.card)) return { card: entry.card, window: w };
        }
        return { inside: true };
    }

    // -------------------------------------------------------------------- peek
    // Windows 11 "Aero Peek" (measured in the VM, see docs/REFERENCE.md): with the pointer on a thumbnail
    // card for ~0.4 s every other window disappears at once and only that window is shown, in place,
    // even if it is minimized; moving to another card of the same flyout crossfades (~130 ms) without a
    // new delay; leaving the cards restores everything immediately. The desktop stays visible.

    _onCardHover(w, hovered) {
        if (!this.applet.enablePeek) return;
        if (hovered) {
            this._peekEndTimer.clear();
            if (this._peeking) this._switchPeek(w);
            else this._peekTimer.set(this.applet.peekDelay, () => this._beginPeek(w));
        } else {
            this._peekTimer.clear();
            if (this._peeking) this._peekEndTimer.set(70, () => this._endPeek());
        }
    }

    // Peek style changed while a peek is showing: show the same window again in the new style.
    restartPeek() {
        const w = this._peekWindow;
        if (!this._peeking || !w) return;
        this._peekTimer.clear();
        this._endPeek();
        this._beginPeek(w);
    }

    // Called when the peek option is switched off while a peek is showing.
    endPeekNow() {
        this._peekTimer.clear();
        this._endPeek();
    }

    _canPeek(w) {
        const actor = w.get_compositor_private();
        if (!actor) return false;
        return w.is_on_all_workspaces() || w.get_workspace() === global.workspace_manager.get_active_workspace();
    }

    _makeClone(w) {
        const actor = w.get_compositor_private();
        const clone = WindowUtils.getCloneOrContent(actor);
        if (!clone) return null;
        const r = w.get_buffer_rect();
        const [aw, ah] = actor.get_size();
        clone.set_position(r.x, r.y);
        clone.set_size(aw, ah);
        clone.opacity = 0;
        Cinnamon.util_set_hidden_from_pick(clone, true);
        global.overlay_group.add_child(clone);
        global.overlay_group.set_child_above_sibling(clone, null);
        this._clones.add(clone);
        // A clone dies with its window: remember it, because touching a disposed actor logs a critical.
        clone.connect('destroy', () => {
            clone._gone = true;
            this._clones.delete(clone);
        });
        return clone;
    }

    _fadeMs() {
        return this.applet.animCards ? 120 : 0;
    }

    _hideActor(a) {
        if (!a) return;
        const ms = this._fadeMs();
        if (!this._hidden.some(([x]) => x === a)) {
            if (a.opacity === 0) return;                 // already invisible for other reasons
            if (a._wlPeekOpacity === undefined) a._wlPeekOpacity = a.opacity;
            this._hidden.push([a, a._wlPeekOpacity]);
        }
        a.remove_all_transitions();
        if (ms) a.ease({ opacity: 0, duration: ms, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        else a.opacity = 0;
    }

    // A peek target is one window, or the windows of a snap group.
    static _list(target) {
        return Array.isArray(target) ? target : (target ? [target] : []);
    }

    _hideOthers(targets) {
        const keep = new Set(targets.map(w => w.get_compositor_private()));
        global.get_window_actors().forEach(a => {
            const type = a.meta_window.get_window_type();
            if (keep.has(a) || type === Meta.WindowType.DESKTOP || type === Meta.WindowType.DOCK) return;
            if (a.meta_window.is_override_redirect()) return;   // menus, tooltips
            this._hideActor(a);
        });
    }

    _fadeBack([a, opacity]) {
        const ms = this._fadeMs();
        try {
            a.remove_all_transitions();
            const done = () => { delete a._wlPeekOpacity; };
            if (ms) a.ease({ opacity: opacity, duration: ms, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete: done });
            else { a.opacity = opacity; done(); }
        } catch (e) { /* window closed while peeking */ }
    }

    _restoreOthers() {
        const hidden = this._hidden;
        this._hidden = [];
        hidden.forEach(entry => this._fadeBack(entry));
    }

    // Clones of the peekable windows of a target, bottom-most first (so a group overlaps as on screen).
    _makeClones(ws) {
        return ws.slice()
            .sort((a, b) => a.get_user_time() - b.get_user_time())
            .map(w => this._makeClone(w))
            .filter(c => c);
    }

    _beginPeek(target) {
        if (!this.isOpen || this._peeking) return;
        const ws = Flyout._list(target).filter(w => this._canPeek(w));
        if (ws.length === 0) return;
        const clones = this._makeClones(ws);
        if (clones.length === 0) return;
        this._peeking = true;
        this._peekWindow = target;
        this._peekClone = clones;
        // 'isolate': every other window fades out and only this one is shown, in place.
        // 'overlay': nothing else changes; the window is shown above whatever is on screen.
        this._peekIsolated = this.applet.peekMode !== 'overlay';
        const ms = this._peekIsolated ? this._fadeMs() : (this.applet.animCards ? 200 : 0);
        clones.forEach(clone => {
            if (ms) clone.ease({ opacity: 255, duration: ms, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            else clone.opacity = 255;
        });
        if (this._peekIsolated) this._hideOthers(ws);
    }

    _switchPeek(target) {
        if (target === this._peekWindow) return;
        const ws = Flyout._list(target).filter(w => this._canPeek(w));
        if (ws.length === 0) return;
        const old = Flyout._list(this._peekClone);
        const clones = this._makeClones(ws);
        if (clones.length === 0) return;
        if (this._peekIsolated) {
            // Only the windows involved change: the new targets are shown, the old ones hidden.
            const newActors = new Set(ws.map(w => w.get_compositor_private()));
            const keep = [];
            this._hidden.forEach(entry => {
                if (newActors.has(entry[0])) this._fadeBack(entry);
                else keep.push(entry);
            });
            this._hidden = keep;
            Flyout._list(this._peekWindow).forEach(w => {
                if (!ws.includes(w)) this._hideActor(w.get_compositor_private());
            });
        }
        this._peekWindow = target;
        this._peekClone = clones;
        const ms = this.applet.animCards ? 130 : 0;
        clones.forEach(clone => {
            clone.ease({ opacity: 255, duration: ms, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            if (!ms) clone.opacity = 255;
        });
        old.forEach(c => {
            c.ease({
                opacity: 0,
                duration: ms,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => this._dropClone(c),
            });
            if (!ms) this._dropClone(c);
        });
    }

    _dropClone(clone) {
        this._clones.delete(clone);
        if (clone._gone) return;
        try {
            clone.remove_all_transitions();
            if (clone.get_parent()) clone.get_parent().remove_child(clone);
            clone.destroy();
        } catch (e) { /* already gone */ }
    }

    _endPeek() {
        this._peekEndTimer.clear();
        this._peekClone = null;
        this._peekWindow = null;
        this._peeking = false;
        this._restoreOthers();
        const ms = !this._peekIsolated && this.applet.animCards ? 120 : 0;
        Array.from(this._clones).forEach(c => {
            if (!ms) {
                this._dropClone(c);
                return;
            }
            this._clones.delete(c);
            c.remove_all_transitions();
            c.ease({ opacity: 0, duration: ms, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete: () => this._dropClone(c) });
        });
    }

    // -------------------------------------------- sticky flyout: outside click / Esc

    // A modal grab makes clicks on other windows reach the stage, so they can dismiss the flyout.
    _armOutside() {
        if (this._captureId) return;
        if (!this._grabbed && this.actor && Main.pushModal(this.actor)) this._grabbed = true;
        this._captureId = global.stage.connect('captured-event', (stage, event) => {
            const type = event.type();
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const src = event.get_source();
                const inside = (this.actor && this.actor.contains(src))
                    || (this.button && this.button.actor.contains(src));
                if (!inside) this.close();
            } else if (type === Clutter.EventType.KEY_PRESS) {
                if (event.get_key_symbol() === Clutter.KEY_Escape) this.close();
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _disarmOutside() {
        if (this._grabbed && this.actor) {
            Main.popModal(this.actor);
            this._grabbed = false;
        }
        if (this._captureId) {
            global.stage.disconnect(this._captureId);
            this._captureId = 0;
        }
    }
}

module.exports = { Flyout };
