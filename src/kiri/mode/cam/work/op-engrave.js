/** swarf: the engrave step — faces the student picks on the part (Kiri's surface select), cut */

import { CamOp } from '../core/op.js';
import { OpTexture } from './op-texture.js';
import { OpPocket } from './op-pocket.js';

// The page (cl-engrave.js, on slice.begin) says how: op.engraveMode
//   'vcarve': a V-bit carves the picked faces' outline (the TEX core's V-carve, sharp corners, no
//             deeper than the faces sit below the top); op.marks[widget.id] carries the outline
//   'pocket': a flat or ball bit clears the picked faces down to them (Kiri's pocket on op.surfaces)
//   anything else: nothing picked, nothing cut
class OpEngrave extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    weight() {
        return 4;
    }

    async slice(progress) {
        let { op, state } = this;
        let mode = op.engraveMode;
        if (mode === 'vcarve') this.inner = new OpTexture(state, op);
        else if (mode === 'pocket' && Object.values(op.surfaces || {}).some(l => l && l.length)) this.inner = new OpPocket(state, { ...op, rename: op.rename ?? 'engrave' });
        else this.inner = null;
        if (this.inner) return this.inner.slice(progress);
    }

    prepare(ops, progress) {
        if (this.inner) return this.inner.prepare(ops, progress);
    }
}

export { OpEngrave };
