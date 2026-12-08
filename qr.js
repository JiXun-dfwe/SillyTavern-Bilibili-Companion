// Minimal zero-dependency QR Code SVG generator (Byte mode, ECC Level L, Versions 1-10)

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(deg) {
    let poly = [1];
    for (let i = 0; i < deg; i++) {
        const next = new Array(poly.length + 1).fill(0);
        for (let j = 0; j < poly.length; j++) {
            next[j] ^= poly[j];
            next[j + 1] ^= gfMul(poly[j], EXP[i]);
        }
        poly = next;
    }
    return poly;
}

function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const res = new Uint8Array(data.length + ecLen);
    res.set(data);
    for (let i = 0; i < data.length; i++) {
        const coef = res[i];
        if (coef !== 0) {
            for (let j = 0; j < gen.length; j++) {
                res[i + j] ^= gfMul(gen[j], coef);
            }
        }
    }
    return res.slice(data.length);
}

// Version specs for ECC Level L: [totalCodewords, ecPerBlock, blocksGroup1, dataPerBlock1, blocksGroup2, dataPerBlock2]
const VERSION_SPECS_L = [
    null,
    [26, 7, 1, 19, 0, 0],
    [44, 10, 1, 34, 0, 0],
    [70, 15, 1, 55, 0, 0],
    [100, 20, 1, 80, 0, 0],
    [134, 26, 1, 108, 0, 0],
    [172, 18, 2, 68, 0, 0],
    [196, 20, 2, 78, 0, 0],
    [242, 24, 2, 97, 0, 0],
    [292, 30, 2, 116, 0, 0],
    [346, 18, 2, 68, 2, 69],
];

const ALIGNMENT_POS = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];

function chooseVersion(byteLen) {
    for (let v = 1; v < VERSION_SPECS_L.length; v++) {
        const [, , b1, d1, b2, d2] = VERSION_SPECS_L[v];
        const capacityBytes = b1 * d1 + b2 * d2;
        const headerBits = 4 + (v <= 9 ? 8 : 16);
        if (headerBits + byteLen * 8 <= capacityBytes * 8) return v;
    }
    throw new Error('Text too long for QR');
}

function buildCodewords(bytes, version) {
    const [, ecPerBlock, b1, d1, b2, d2] = VERSION_SPECS_L[version];
    const totalData = b1 * d1 + b2 * d2;
    const bits = [];
    const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };

    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);

    const maxBits = totalData * 8;
    for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const padBytes = [0xec, 0x11];
    let padIdx = 0;
    while (bits.length < maxBits) {
        pushBits(padBytes[padIdx++ % 2], 8);
    }

    const dataBytes = new Uint8Array(totalData);
    for (let i = 0; i < totalData; i++) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
        dataBytes[i] = b;
    }

    const blocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let i = 0; i < b1; i++) {
        const blk = dataBytes.slice(offset, offset + d1);
        offset += d1;
        blocks.push(blk);
        ecBlocks.push(rsEncode(blk, ecPerBlock));
    }
    for (let i = 0; i < b2; i++) {
        const blk = dataBytes.slice(offset, offset + d2);
        offset += d2;
        blocks.push(blk);
        ecBlocks.push(rsEncode(blk, ecPerBlock));
    }

    const out = [];
    const maxDataLen = Math.max(d1, d2);
    for (let i = 0; i < maxDataLen; i++) {
        for (const blk of blocks) if (i < blk.length) out.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
        for (const ec of ecBlocks) out.push(ec[i]);
    }
    return out;
}

function createMatrix(version) {
    const size = version * 4 + 17;
    const m = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
    const fixed = Array.from({ length: size }, () => new Uint8Array(size));

    const setMod = (r, c, val, isFixed = true) => {
        if (r < 0 || r >= size || c < 0 || c >= size) return;
        m[r][c] = val ? 1 : 0;
        if (isFixed) fixed[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
        for (let dr = -1; dr <= 7; dr++) {
            for (let dc = -1; dc <= 7; dc++) {
                const r = r0 + dr;
                const c = c0 + dc;
                if (r < 0 || r >= size || c < 0 || c >= size) continue;
                const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
                const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
                setMod(r, c, inOuter && (onBorder || inCenter), true);
            }
        }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Alignment patterns
    const pos = ALIGNMENT_POS[version];
    for (const r of pos) {
        for (const c of pos) {
            if (fixed[r][c]) continue;
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    const isDark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
                    setMod(r + dr, c + dc, isDark, true);
                }
            }
        }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
        if (!fixed[6][i]) setMod(6, i, i % 2 === 0, true);
        if (!fixed[i][6]) setMod(i, 6, i % 2 === 0, true);
    }

    // Dark module & reserved format info
    setMod(size - 8, 8, 1, true);
    for (let i = 0; i < 9; i++) {
        if (!fixed[8][i]) setMod(8, i, 0, true);
        if (!fixed[i][8]) setMod(i, 8, 0, true);
    }
    for (let i = 0; i < 8; i++) {
        if (!fixed[8][size - 1 - i]) setMod(8, size - 1 - i, 0, true);
        if (!fixed[size - 1 - i][8]) setMod(size - 1 - i, 8, 0, true);
    }

    if (version >= 7) {
        // Reserve version info
        for (let i = 0; i < 6; i++) {
            for (let j = 0; j < 3; j++) {
                setMod(i, size - 11 + j, 0, true);
                setMod(size - 11 + j, i, 0, true);
            }
        }
    }

    return { size, m, fixed };
}

function placeData(size, m, fixed, codewords) {
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let up = true;
    for (let col = size - 1; col > 0; col -= 2) {
        if (col === 6) col--;
        for (let i = 0; i < size; i++) {
            const r = up ? size - 1 - i : i;
            for (let dx = 0; dx < 2; dx++) {
                const c = col - dx;
                if (!fixed[r][c]) {
                    const bit = bitIdx < totalBits
                        ? (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1
                        : 0;
                    m[r][c] = bit;
                    bitIdx++;
                }
            }
        }
        up = !up;
    }
}

function applyFormatAndMask(size, m, fixed, maskId, version) {
    const cloned = m.map((row) => Int8Array.from(row));
    const maskFn = [
        (r, c) => (r + c) % 2 === 0,
        (r) => r % 2 === 0,
        (_r, c) => c % 3 === 0,
        (r, c) => (r + c) % 3 === 0,
        (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
        (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
        (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
        (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
    ][maskId];

    for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
            if (!fixed[r][c] && maskFn(r, c)) cloned[r][c] ^= 1;
        }
    }

    // Format info for ECC L (01) + maskId
    const data = (0b01 << 3) | maskId;
    let rem = data << 10;
    const gen = 0b10100110111;
    for (let i = 4; i >= 0; i--) {
        if (rem & (1 << (i + 10))) rem ^= gen << i;
    }
    const formatBits = ((data << 10) | rem) ^ 0b101010000010010;

    for (let i = 0; i < 6; i++) {
        const bit = (formatBits >> i) & 1;
        cloned[8][i] = bit;
        cloned[size - 1 - i][8] = bit;
    }
    cloned[8][7] = (formatBits >> 6) & 1;
    cloned[size - 7][8] = (formatBits >> 6) & 1;
    cloned[8][8] = (formatBits >> 7) & 1;
    cloned[8][size - 8] = (formatBits >> 7) & 1;
    cloned[7][8] = (formatBits >> 8) & 1;
    cloned[8][size - 7] = (formatBits >> 8) & 1;
    for (let i = 9; i < 15; i++) {
        const bit = (formatBits >> i) & 1;
        cloned[14 - i][8] = bit;
        cloned[8][size - 15 + i] = bit;
    }

    if (version >= 7) {
        let vRem = version << 12;
        const vGen = 0b1111100100101;
        for (let i = 5; i >= 0; i--) {
            if (vRem & (1 << (i + 12))) vRem ^= vGen << i;
        }
        const vBits = (version << 12) | vRem;
        for (let i = 0; i < 18; i++) {
            const bit = (vBits >> i) & 1;
            const r = Math.floor(i / 3);
            const c = size - 11 + (i % 3);
            cloned[r][c] = bit;
            cloned[c][r] = bit;
        }
    }

    return cloned;
}

export function renderQrSvg(text, pxSize = 180) {
    const bytes = new TextEncoder().encode(text);
    const version = chooseVersion(bytes.length);
    const codewords = buildCodewords(bytes, version);
    const { size, m, fixed } = createMatrix(version);
    placeData(size, m, fixed, codewords);

    // Pick mask 0 or evaluate simple penalty (mask 2 or 0 works cleanly; evaluate all 8)
    let best = null;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
        const cand = applyFormatAndMask(size, m, fixed, mask, version);
        let dark = 0;
        let runs = 0;
        for (let r = 0; r < size; r++) {
            let run = 1;
            for (let c = 0; c < size; c++) {
                if (cand[r][c]) dark++;
                if (c > 0 && cand[r][c] === cand[r][c - 1]) {
                    run++;
                    if (run === 5) runs += 3;
                    else if (run > 5) runs += 1;
                } else {
                    run = 1;
                }
            }
        }
        const ratioPenalty = Math.abs((dark * 100) / (size * size) - 50) * 2;
        const score = runs + ratioPenalty;
        if (score < bestScore) {
            bestScore = score;
            best = cand;
        }
    }

    const rects = [];
    for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
            if (best[r][c]) rects.push(`<rect x="${c + 2}" y="${r + 2}" width="1" height="1"/>`);
        }
    }
    const vb = size + 4;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${pxSize}" height="${pxSize}" viewBox="0 0 ${vb} ${vb}" shape-rendering="crispEdges"><rect width="${vb}" height="${vb}" fill="#fff"/><g fill="#000">${rects.join('')}</g></svg>`;
}
