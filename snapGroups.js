// Snap groups (Windows 11): windows placed side by side through Snap Assist are shown as one extra
// "Grupo" card in the thumbnail flyout of every app that has a window in the group (measured in the VM,
// see docs/REFERENCE.md). The win11-snap daemon records who was placed where in
// $XDG_RUNTIME_DIR/win11-snap-groups; whether a member is still in its place is decided here, when the
// flyout opens, because windows can be moved, maximized or closed at any moment.
//
// File format (rewritten atomically by the daemon):
//   group <id> <workarea x> <y> <w> <h>
//   member <xid hex> <frame x> <y> <w> <h>
const { GLib, Meta } = imports.gi;

const TOLERANCE = 16;   // px a member may differ from where Snap Assist put it

function groupsPath() {
    return GLib.build_filenamev([GLib.get_user_runtime_dir(), 'win11-snap-groups']);
}

// Parses the daemon file: [{ id, wa: [x,y,w,h], members: [{ xid, rect: [x,y,w,h] }] }]
function parseGroups(text) {
    const groups = [];
    let cur = null;
    for (const line of String(text).split('\n')) {
        const f = line.trim().split(/\s+/);
        if (f[0] === 'group' && f.length >= 6) {
            cur = { id: parseInt(f[1], 10), wa: f.slice(2, 6).map(Number), members: [] };
            groups.push(cur);
        } else if (f[0] === 'member' && f.length >= 6 && cur) {
            cur.members.push({ xid: parseInt(f[1], 16), rect: f.slice(2, 6).map(Number) });
        }
    }
    return groups.filter(g => g.id > 0 && g.members.length >= 2);
}

class SnapGroups {
    constructor() {
        this._path = groupsPath();
        this._text = null;
        this._groups = [];
    }

    // The file is a few lines: reading it when a flyout opens costs less than watching it. It is only
    // parsed again when its text changed.
    _refresh() {
        let text = '';
        try {
            const [ok, contents] = GLib.file_get_contents(this._path);
            if (ok) text = imports.byteArray.toString(contents);
        } catch (e) { /* no daemon, or no group yet */ }
        if (text === this._text) return;
        this._text = text;
        this._groups = parseGroups(text);
    }

    static _inPlace(w, r) {
        if (w.minimized) return true;
        if (w.get_maximized && w.get_maximized() === Meta.MaximizeFlags.BOTH) return false;
        if (w.is_fullscreen && w.is_fullscreen()) return false;
        const f = w.get_frame_rect();
        return Math.abs(f.x - r[0]) <= TOLERANCE && Math.abs(f.y - r[1]) <= TOLERANCE &&
            Math.abs(f.width - r[2]) <= TOLERANCE && Math.abs(f.height - r[3]) <= TOLERANCE;
    }

    // Live groups that contain at least one of `windows`, each with the members still in place, in the
    // order they were snapped: [{ id, wa, members: [{ window, rect }] }]. A group needs two such members.
    groupsFor(windows) {
        if (!windows || windows.length === 0) return [];
        this._refresh();
        if (this._groups.length === 0) return [];
        const byXid = new Map();
        global.get_window_actors().forEach(a => {
            const w = a.meta_window;
            if (w) byXid.set(w.get_xwindow(), w);
        });
        const wanted = new Set(windows);
        const out = [];
        for (const g of this._groups) {
            const members = [];
            for (const m of g.members) {
                const w = byXid.get(m.xid);
                if (w && SnapGroups._inPlace(w, m.rect)) members.push({ window: w, rect: m.rect });
            }
            if (members.length >= 2 && members.some(m => wanted.has(m.window))) {
                out.push({ id: g.id, wa: g.wa, members });
            }
        }
        return out;
    }

    // Identity of what a list of groups would show (to skip rebuilding an unchanged flyout).
    static signature(groups) {
        return groups.map(g => g.id + ':' + g.members.map(m => m.window.get_id()).join(',')).join(';');
    }
}

module.exports = { SnapGroups, parseGroups, groupsPath };
