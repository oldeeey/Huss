// SkinShot Studio: loads one Deadlock skin into the open "Deadlock Source" project and saves it as the skin's
// own project. Called by "SkinShot\Load into After Effects.jsx" in the skin folder (written by the app), with
// the skin folder: Footages\<Skin Hero>\ holding SkinShot\skinshot.json and Videos\Intro.mov.
//
// What it changes, as one undo step, finding everything by name or role (never by position):
//   Footage & Audio  the start clip (the first enabled video layer in time) plays Videos\Intro.mov;
//                    the gameplay clip (the next enabled video layer) plays the chosen recording, when one is given
//   Main Comp        COLOR CONTROLS > Theme Color = the accent
//   Name & Credit    "Lawliet" layer = skin name, "Pocket" layer = hero name, "MADE BY: ..." = credit
// then saves Footages\<Skin Hero>\<Skin Hero>.aep (the previous one is kept as SkinShot\Previous project.aep).
// ExtendScript (ES3): no let/const, no arrow functions, no JSON object.
(function () {
    function readJson(file) {
        file.encoding = 'UTF-8';
        if (!file.open('r')) throw new Error('Could not read ' + file.fsName);
        var text = file.read(); file.close();
        return eval('(' + text + ')');
    }
    function compNamed(name) {
        for (var i = 1; i <= app.project.numItems; i++) {
            var it = app.project.item(i);
            if (it instanceof CompItem && it.name === name) return it;
        }
        return null;
    }
    function hexToRgb(hex) {
        var h = String(hex || '').replace('#', '');
        if (h.length !== 6) return null;
        return [parseInt(h.substr(0, 2), 16) / 255, parseInt(h.substr(2, 2), 16) / 255, parseInt(h.substr(4, 2), 16) / 255];
    }
    // the enabled layers that play a video file, earliest first
    function videoLayers(comp) {
        var out = [];
        for (var i = 1; i <= comp.numLayers; i++) {
            var l = comp.layer(i);
            if (!(l instanceof AVLayer) || !l.enabled || !l.source || !(l.source instanceof FootageItem)) continue;
            var src = l.source;
            if (!src.file || !src.hasVideo || src.mainSource instanceof SolidSource) continue;
            out.push(l);
        }
        out.sort(function (a, b) { return a.inPoint - b.inPoint; });
        return out;
    }
    function setText(layer, value) {
        var prop = layer.property('Source Text');
        if (!prop) return false;
        var doc = prop.value;
        doc.text = value;
        if (prop.numKeys > 0) { for (var k = 1; k <= prop.numKeys; k++) { var d = prop.keyValue(k); d.text = value; prop.setValueAtKey(k, d); } }
        else prop.setValue(doc);
        return true;
    }
    // A long name is made smaller until the line fits the frame (88% of the comp's width, as seen on screen with
    // the layer's scale), keeping its font, style and position: "Demoncursed Vayne" no longer runs off the sides.
    // Measured once the layer is fully in (its middle), a few passes because tracking does not scale exactly.
    var FIT = 0.94;
    function scaleFont(prop, k) {
        if (prop.numKeys > 0) { for (var i = 1; i <= prop.numKeys; i++) { var d = prop.keyValue(i); d.fontSize = d.fontSize * k; prop.setValueAtKey(i, d); } }
        else { var doc = prop.value; doc.fontSize = doc.fontSize * k; prop.setValue(doc); }
    }
    // returns { note, lost }: lost = how many pixels (on screen) the line's top came down, as the text sits on its
    // baseline; the line above moves down by that much so the gap between them stays as designed
    function fitText(layer, comp) {
        var prop = layer.property('Source Text');
        if (!prop) return { note: '', lost: 0 };
        var t = layer.inPoint + (layer.outPoint - layer.inPoint) * 0.6;
        var max = comp.width * FIT, shrunk = 1, h0 = null, h1 = 0;
        for (var pass = 0; pass < 5; pass++) {
            var r = layer.sourceRectAtTime(t, false);
            var s = layer.property('ADBE Transform Group').property('ADBE Scale').valueAtTime(t, false);
            var w = r.width * Math.abs(s[0]) / 100;
            h1 = -r.top * Math.abs(s[1]) / 100;          // height above the baseline
            if (h0 === null) h0 = h1;
            if (!(w > max)) break;
            var k = (max / w) * 0.995;
            scaleFont(prop, k); shrunk *= k;
        }
        if (shrunk < 0.999) { var r2 = layer.sourceRectAtTime(t, false), s2 = layer.property('ADBE Transform Group').property('ADBE Scale').valueAtTime(t, false); h1 = -r2.top * Math.abs(s2[1]) / 100; }
        return { note: shrunk < 0.999 ? ' (made ' + Math.round(shrunk * 100) + '% of its size to fit)' : '', lost: Math.max(0, (h0 || 0) - h1) };
    }
    // moves a layer down by dy pixels, keyframes included (position as one property or as separate X/Y)
    function moveDown(layer, dy) {
        if (!layer || !(dy > 0.5)) return;
        var tr = layer.property('ADBE Transform Group'), pos = tr.property('ADBE Position');
        var p = pos.dimensionsSeparated ? tr.property('ADBE Position_1') : pos;
        var add = function (v) { if (pos.dimensionsSeparated) return v + dy; var c = v.slice(); c[1] += dy; return c; };
        if (p.numKeys > 0) { for (var i = 1; i <= p.numKeys; i++) p.setValueAtKey(i, add(p.keyValue(i))); }
        else p.setValue(add(p.value));
    }
    // fits the skin and hero lines of one title (the hero line sits above the skin line)
    function fitTitle(comp, skinL, heroL, label, notes) {
        if (skinL) { var a = fitText(skinL, comp); if (a.note) notes.push(label + 'skin' + a.note); moveDown(heroL, a.lost); }
        if (heroL) { var b = fitText(heroL, comp); if (b.note) notes.push(label + 'hero' + b.note); }
    }
    function layerNamed(comp, test) {
        for (var i = 1; i <= comp.numLayers; i++) if (test(comp.layer(i).name)) return comp.layer(i);
        return null;
    }

    function load(dir) {
        var notes = [];
        var cfg = readJson(new File(dir.fsName + '/SkinShot/skinshot.json'));
        app.beginUndoGroup('SkinShot: load ' + cfg.name);
        try {
            // 1. the videos
            var fa = compNamed('Footage & Audio');
            if (!fa) throw new Error('The "Footage & Audio" composition was not found.');
            var vids = videoLayers(fa);
            if (cfg.video) {
                var intro = new File(dir.fsName + '/' + cfg.video);
                if (!intro.exists) throw new Error('The intro was not found: ' + intro.fsName);
                if (!vids.length) throw new Error('No video layer to put the intro on in "Footage & Audio".');
                var was = vids[0].source.name;
                vids[0].source.replace(intro);
                notes.push('Intro: ' + was + ' -> ' + intro.name);
            }
            if (cfg.gameplay) {
                var rec = new File(cfg.gameplay);
                if (!rec.exists) notes.push('Gameplay recording not found, left as it was: ' + rec.fsName);
                else if (vids.length < 2) notes.push('No second video layer for the gameplay recording.');
                else { var was2 = vids[1].source.name; vids[1].source.replace(rec); notes.push('Gameplay: ' + was2 + ' -> ' + rec.name); }
            }
            // 2. the theme colour
            var main = compNamed('Main Comp');
            var rgb = hexToRgb(cfg.accent);
            if (main && rgb) {
                var cc = main.layer('COLOR CONTROLS');
                var fx = cc && cc.property('ADBE Effect Parade') && cc.property('ADBE Effect Parade').property('Theme Color');
                if (fx) { fx.property(1).setValue(rgb); notes.push('Theme colour: ' + cfg.accent); }
                else notes.push('COLOR CONTROLS > Theme Color was not found; the colour is unchanged.');
            }
            // 3. the names (the thumbnail title follows these by expression)
            var nc = compNamed('Name & Credit');
            if (nc) {
                var skinL = nc.layer('Lawliet') || nc.layer(4), heroL = nc.layer('Pocket') || nc.layer(3);
                if (cfg.skin && skinL && setText(skinL, cfg.skin)) notes.push('Skin: ' + cfg.skin);
                if (cfg.hero && heroL && setText(heroL, cfg.hero)) notes.push('Hero: ' + cfg.hero);
                fitTitle(nc, skinL, heroL, 'Title ', notes);
                if (cfg.credit) {
                    var cr = layerNamed(nc, function (n) { return /^MADE BY/i.test(n); });
                    if (cr && setText(cr, 'MADE BY: ' + cfg.credit)) notes.push('Credit: ' + cfg.credit + fitText(cr, nc).note);
                }
            } else notes.push('"Name & Credit" was not found; the names are unchanged.');
            // the thumbnail's title copies only the words (by expression) and keeps its own, bigger size: fitted too
            var th = compNamed('THUMBNAIL - Title without Credit');
            if (th) fitTitle(th, th.layer('Lawliet'), th.layer('Pocket'), 'Thumbnail ', notes);
        } finally { app.endUndoGroup(); }

        // 4. saved as the skin's own project; the one before is kept
        var target = new File(dir.fsName + '/' + cfg.name + '.aep');
        if (target.exists) {
            var prev = new File(dir.fsName + '/SkinShot/Previous project.aep');
            if (prev.exists) prev.remove();
            target.copy(prev.fsName);
        }
        app.project.save(target);
        notes.push('Saved as ' + decodeURI(target.name));
        return { ok: true, message: notes.join('\n') };
    }

    $.global.SkinShotDeadlock = { load: function (dir) { try { return load(dir); } catch (e) { return { ok: false, message: (e.message || String(e)) + (e.line ? ' (line ' + e.line + ')' : '') }; } } };
})();
