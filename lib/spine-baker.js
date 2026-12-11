'use strict';

const fs = require('fs');
const path = require('path');
const { SpineParser } = require('./spine-parser');
const { FastSpineBinary } = require('./fastspine-binary');

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const RENDERABLE_ATT_TYPES = new Set(['region', 'mesh', 'linkedmesh']);

function clamp(v, min, max) {
    return v < min ? min : (v > max ? max : v);
}

function parseHexColor(hex) {
    if (!hex) return { r: 1, g: 1, b: 1, a: 1 };
    if (hex.startsWith('#')) hex = hex.substring(1);
    if (hex.length === 6) hex += 'ff';
    const num = parseInt(hex, 16);
    return {
        r: ((num >>> 24) & 0xff) / 255,
        g: ((num >>> 16) & 0xff) / 255,
        b: ((num >>> 8) & 0xff) / 255,
        a: (num & 0xff) / 255,
    };
}

function packColorRGBA8(r, g, b, a) {
    const ir = Math.round(clamp(r, 0, 1) * 255);
    const ig = Math.round(clamp(g, 0, 1) * 255);
    const ib = Math.round(clamp(b, 0, 1) * 255);
    const ia = Math.round(clamp(a, 0, 1) * 255);
    return ((ir & 0xff) | ((ig & 0xff) << 8) | ((ib & 0xff) << 16) | ((ia & 0xff) << 24)) >>> 0;
}

/**
 * Spine 3.8 normalized cubic bezier: P0=(0,0), P1=(cx1,cy1), P2=(cx2,cy2), P3=(1,1)
 */
function solveBezier38(cx1, cy1, cx2, cy2, t) {
    let low = 0;
    let high = 1;
    let sampleT = t;
    for (let i = 0; i < 12; i++) {
        const u = 1 - sampleT;
        const currentX = 3 * u * u * sampleT * cx1 + 3 * u * sampleT * sampleT * cx2 + sampleT * sampleT * sampleT;
        if (Math.abs(currentX - t) < 0.0005) break;
        if (currentX < t) low = sampleT;
        else high = sampleT;
        sampleT = (low + high) * 0.5;
    }
    const u = 1 - sampleT;
    return 3 * u * u * sampleT * cy1 + 3 * u * sampleT * sampleT * cy2 + sampleT * sampleT * sampleT;
}

/**
 * Spine 4.x absolute cubic bezier: P0=(t1,v1), P1=(cx1,cy1), P2=(cx2,cy2), P3=(t2,v2)
 */
function solveBezier4(t1, v1, cx1, cy1, cx2, cy2, t2, v2, t) {
    if (t <= t1) return v1;
    if (t >= t2) return v2;
    let low = 0;
    let high = 1;
    let s = (t - t1) / (t2 - t1);
    for (let i = 0; i < 16; i++) {
        const u = 1 - s;
        const x = u * u * u * t1 + 3 * u * u * s * cx1 + 3 * u * s * s * cx2 + s * s * s * t2;
        if (Math.abs(x - t) < 0.0001) break;
        if (x < t) low = s;
        else high = s;
        s = (low + high) * 0.5;
    }
    const u = 1 - s;
    return u * u * u * v1 + 3 * u * u * s * cy1 + 3 * u * s * s * cy2 + s * s * s * v2;
}

function evaluateTimelineAlpha38(kf1, kf2, t) {
    const t1 = kf1.time !== undefined ? kf1.time : 0;
    const t2 = kf2 && kf2.time !== undefined ? kf2.time : t1;
    if (!kf2 || t <= t1) return 0;
    if (t >= t2) return 1;
    const duration = t2 - t1;
    if (duration <= 0) return 0;
    const progress = (t - t1) / duration;
    const curve = kf1.curve;
    if (curve === 'stepped') return 0;
    if (Array.isArray(curve) && curve.length >= 4) {
        return solveBezier38(curve[0], curve[1], curve[2], curve[3], progress);
    }
    if (typeof curve === 'number') {
        const c2 = kf1.c2 !== undefined ? kf1.c2 : 0;
        const c3 = kf1.c3 !== undefined ? kf1.c3 : 1;
        const c4 = kf1.c4 !== undefined ? kf1.c4 : 1;
        return solveBezier38(curve, c2, c3, c4, progress);
    }
    return progress;
}

function evaluateChannel4(kf1, kf2, v1, v2, t, channelIdx = 0) {
    const t1 = kf1.time !== undefined ? kf1.time : 0;
    const t2 = kf2 && kf2.time !== undefined ? kf2.time : t1;
    if (!kf2 || t <= t1) return v1;
    if (t >= t2) return v2;
    const curve = kf1.curve;
    if (curve === 'stepped') return v1;
    const base = channelIdx * 4;
    if (Array.isArray(curve) && curve.length >= base + 4) {
        return solveBezier4(
            t1, v1,
            curve[base], curve[base + 1],
            curve[base + 2], curve[base + 3],
            t2, v2,
            t
        );
    }
    const duration = t2 - t1;
    if (duration <= 0) return v1;
    return v1 + (v2 - v1) * ((t - t1) / duration);
}

/**
 * Resolve Cocos Creator's Emscripten Spine WASM directory for the requested runtime version ('3.8' | '4.2')
 * @param {'3.8'|'4.2'} [runtimeVersion='3.8']
 * @returns {string|null}
 */
function resolveSpineWasmDir(runtimeVersion = '3.8') {
    const version = runtimeVersion === '4.2' ? '4.2' : '3.8';
    const candidates = [];

    if (typeof Editor !== 'undefined' && Editor.App && Editor.App.path) {
        const appPath = Editor.App.path;
        candidates.push(appPath);
        candidates.push(path.dirname(appPath));
        candidates.push(path.dirname(path.dirname(appPath)));
        candidates.push(path.dirname(path.dirname(path.dirname(appPath))));
    }
    if (process.env.COCOS_CREATOR_ROOT) {
        candidates.push(process.env.COCOS_CREATOR_ROOT);
    }
    const cfgPath = 'E:/.cocos/.reverse/EDITOR/config.json';
    if (fs.existsSync(cfgPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
            if (cfg.creatorRoot) candidates.push(cfg.creatorRoot);
        } catch (e) {}
    }
    candidates.push('E:/Editor/Creator/3.8.8');
    candidates.push('E:/__pTSern/pTS_cc_engine_3x');

    const subPaths = [
        `resources/resources/3d/engine/native/external/emscripten/spine/${version}`,
        `resources/3d/engine/native/external/emscripten/spine/${version}`,
        `3d/engine/native/external/emscripten/spine/${version}`,
        `native/external/emscripten/spine/${version}`,
    ];

    for (const root of candidates) {
        if (!root) continue;
        for (const sub of subPaths) {
            const p = path.join(root, sub);
            if (fs.existsSync(path.join(p, 'spine.wasm')) && fs.existsSync(path.join(p, 'spine.wasm.js'))) {
                return p;
            }
        }
    }
    return null;
}

class BoneState {
    constructor(def, index) {
        this.def = def;
        this.name = def.name;
        this.index = index;
        this.parentIndex = -1;
        this.setupX = def.x || 0;
        this.setupY = def.y || 0;
        this.setupRotation = def.rotation || 0;
        this.setupScaleX = def.scaleX !== undefined ? def.scaleX : 1;
        this.setupScaleY = def.scaleY !== undefined ? def.scaleY : 1;
        this.setupShearX = def.shearX || 0;
        this.setupShearY = def.shearY || 0;
        this.inherit = String(def.inherit || def.transform || 'normal').toLowerCase();

        this.x = this.setupX;
        this.y = this.setupY;
        this.rotation = this.setupRotation;
        this.scaleX = this.setupScaleX;
        this.scaleY = this.setupScaleY;
        this.shearX = this.setupShearX;
        this.shearY = this.setupShearY;

        this.a = 1; this.b = 0;
        this.c = 0; this.d = 1;
        this.tx = 0; this.ty = 0;
    }

    reset() {
        this.x = this.setupX;
        this.y = this.setupY;
        this.rotation = this.setupRotation;
        this.scaleX = this.setupScaleX;
        this.scaleY = this.setupScaleY;
        this.shearX = this.setupShearX;
        this.shearY = this.setupShearY;
    }

    updateWorldTransform(parent) {
        const rotationY = this.rotation + 90 + this.shearY;
        const rotYRad = rotationY * DEG_TO_RAD;
        const rotXRad = (this.rotation + this.shearX) * DEG_TO_RAD;

        const la = Math.cos(rotXRad) * this.scaleX;
        const lb = Math.cos(rotYRad) * this.scaleY;
        const lc = Math.sin(rotXRad) * this.scaleX;
        const ld = Math.sin(rotYRad) * this.scaleY;
        const ltx = this.x;
        const lty = this.y;

        if (!parent) {
            this.a = la; this.b = lb;
            this.c = lc; this.d = ld;
            this.tx = ltx; this.ty = lty;
            return;
        }

        const pa = parent.a, pb = parent.b, pc = parent.c, pd = parent.d;
        this.tx = pa * ltx + pb * lty + parent.tx;
        this.ty = pc * ltx + pd * lty + parent.ty;

        switch (this.inherit) {
            case 'onlytranslation':
                this.a = la;
                this.b = lb;
                this.c = lc;
                this.d = ld;
                break;

            case 'norotationorreflection': {
                let s = pa * pa + pc * pc;
                let prx;
                if (s > 0.0001) {
                    s = Math.abs(pa * pd - pb * pc) / s;
                    const pbx = pc * s;
                    const pdy = pa * s;
                    prx = Math.atan2(pc, pa) * RAD_TO_DEG;
                    const rotX = (this.rotation - prx + this.shearX) * DEG_TO_RAD;
                    const rotY = (this.rotation - prx + 90 + this.shearY) * DEG_TO_RAD;
                    const nla = Math.cos(rotX) * this.scaleX;
                    const nlb = Math.cos(rotY) * this.scaleY;
                    const nlc = Math.sin(rotX) * this.scaleX;
                    const nld = Math.sin(rotY) * this.scaleY;
                    this.a = pa * nla + pbx * nlc;
                    this.b = pa * nlb + pbx * nld;
                    this.c = pc * nla + pdy * nlc;
                    this.d = pc * nlb + pdy * nld;
                } else {
                    const pbx = -pb;
                    const pdy = pd;
                    prx = 90 - Math.atan2(pd, pb) * RAD_TO_DEG;
                    const rotX = (this.rotation - prx + this.shearX) * DEG_TO_RAD;
                    const rotY = (this.rotation - prx + 90 + this.shearY) * DEG_TO_RAD;
                    const nla = Math.cos(rotX) * this.scaleX;
                    const nlb = Math.cos(rotY) * this.scaleY;
                    const nlc = Math.sin(rotX) * this.scaleX;
                    const nld = Math.sin(rotY) * this.scaleY;
                    this.a = 0 * nla + pbx * nlc;
                    this.b = 0 * nlb + pbx * nld;
                    this.c = 0 * nla + pdy * nlc;
                    this.d = 0 * nlb + pdy * nld;
                }
                break;
            }

            case 'noscale':
            case 'noscaleorreflection': {
                const r = this.rotation * DEG_TO_RAD;
                const cos = Math.cos(r);
                const sin = Math.sin(r);
                let za = pa * cos + pb * sin;
                let zc = pc * cos + pd * sin;
                let s = Math.sqrt(za * za + zc * zc);
                if (s > 0.00001) s = 1 / s;
                za *= s;
                zc *= s;
                s = Math.sqrt(za * za + zc * zc);
                const r2 = Math.PI * 0.5 + Math.atan2(zc, za);
                let zb = Math.cos(r2) * s;
                let zd = Math.sin(r2) * s;
                if (this.inherit === 'noscale' && (pa * pd - pb * pc < 0)) {
                    zb = -zb;
                    zd = -zd;
                }
                const sx = Math.cos(this.shearX * DEG_TO_RAD) * this.scaleX;
                const sy = Math.cos((90 + this.shearY) * DEG_TO_RAD) * this.scaleY;
                const cx = Math.sin(this.shearX * DEG_TO_RAD) * this.scaleX;
                const cy = Math.sin((90 + this.shearY) * DEG_TO_RAD) * this.scaleY;
                this.a = za * sx + zb * cx;
                this.b = za * sy + zb * cy;
                this.c = zc * sx + zd * cx;
                this.d = zc * sy + zd * cy;
                break;
            }

            default:
                this.a = pa * la + pb * lc;
                this.b = pa * lb + pb * ld;
                this.c = pc * la + pd * lc;
                this.d = pc * lb + pd * ld;
                break;
        }
    }

    worldToLocal(x, y) {
        const det = this.a * this.d - this.b * this.c;
        if (Math.abs(det) < 0.00001) return { x: 0, y: 0 };
        const dx = x - this.tx;
        const dy = y - this.ty;
        return {
            x: (dx * this.d - dy * this.b) / det,
            y: (dy * this.a - dx * this.c) / det,
        };
    }
}

class SlotState {
    constructor(def, index, boneIndex) {
        this.def = def;
        this.name = def.name;
        this.index = index;
        this.boneIndex = boneIndex;
        this.setupAttachment = def.attachment || null;
        this.setupColor = parseHexColor(def.color);
        this.attachment = this.setupAttachment;
        this.color = { ...this.setupColor };
    }

    reset() {
        this.attachment = this.setupAttachment;
        this.color = { ...this.setupColor };
    }
}

class SpineBaker {
    constructor(skeletonData, atlas, options = {}) {
        this.skeleton = skeletonData;
        this.atlas = atlas;
        this.options = options;
        this.fps = options.fps || 30;
        this.skinName = options.skin || 'default';
        this.spineJsonPath = options.spineJsonPath;
        this.atlasPath = options.atlasPath;
        this.spineVersion = SpineParser.detectVersion(skeletonData, atlas);
        this.isV4 = this.spineVersion.isV4;
        this.initSkeleton();
        this.initTopology();
    }

    getSkinNames() {
        if (this.options && this.options.skin && this.options.skin !== 'all') {
            return [this.options.skin];
        }
        if (this.options && Array.isArray(this.options.skins) && this.options.skins.length > 0) {
            return this.options.skins;
        }
        const names = Array.from(this.skins.keys());
        if (names.length === 0) return ['default'];
        return names;
    }

    setSkin(skinName) {
        this.skinName = skinName;
        for (const slot of this.slots) {
            slot.reset();
        }
    }

    initSkeleton() {
        this.bones = [];
        this.boneMap = new Map();
        for (let i = 0; i < (this.skeleton.bones || []).length; i++) {
            const def = this.skeleton.bones[i];
            const bone = new BoneState(def, i);
            this.bones.push(bone);
            this.boneMap.set(def.name, bone);
        }
        for (let i = 0; i < this.bones.length; i++) {
            const bone = this.bones[i];
            bone.children = [];
            if (bone.def.parent && this.boneMap.has(bone.def.parent)) {
                bone.parentIndex = this.boneMap.get(bone.def.parent).index;
            }
        }
        for (let i = 0; i < this.bones.length; i++) {
            const bone = this.bones[i];
            if (bone.parentIndex >= 0) {
                this.bones[bone.parentIndex].children.push(bone);
            }
        }

        this.slots = [];
        this.slotMap = new Map();
        for (let i = 0; i < (this.skeleton.slots || []).length; i++) {
            const def = this.skeleton.slots[i];
            const boneIdx = this.boneMap.has(def.bone) ? this.boneMap.get(def.bone).index : 0;
            const slot = new SlotState(def, i, boneIdx);
            this.slots.push(slot);
            this.slotMap.set(def.name, slot);
        }

        this.skins = new Map();
        if (Array.isArray(this.skeleton.skins)) {
            for (const skin of this.skeleton.skins) {
                this.skins.set(skin.name, skin.attachments || {});
            }
        } else if (this.skeleton.skins) {
            for (const [name, atts] of Object.entries(this.skeleton.skins)) {
                this.skins.set(name, atts);
            }
        }

        this.constraints = [];
        if (this.skeleton.ik) {
            for (const ik of this.skeleton.ik) {
                this.constraints.push({ type: 'ik', order: ik.order !== undefined ? ik.order : 0, data: ik });
            }
        }
        if (this.skeleton.transform) {
            for (const tc of this.skeleton.transform) {
                this.constraints.push({ type: 'transform', order: tc.order !== undefined ? tc.order : 0, data: tc });
            }
        }
        this.constraints.sort((a, b) => a.order - b.order);
    }

    /**
     * Resolve parent mesh definition for a linkedmesh attachment
     */
    resolveMeshGeometry(slotName, attDef) {
        let cur = attDef;
        let guard = 0;
        while (cur && cur.type === 'linkedmesh' && cur.parent && guard++ < 8) {
            const parentSkinName = cur.skin || 'default';
            const parentSkin = this.skins.get(parentSkinName) || this.skins.get('default');
            const next = parentSkin && parentSkin[slotName] ? parentSkin[slotName][cur.parent] : null;
            if (!next) break;
            cur = next;
        }
        return cur || attDef;
    }

    /**
     * Dedicated Attachment Topology
     * Gives every renderable slot attachment its own dedicated vertex and triangle range
     * to eliminate stretched triangle artifacts when slots switch attachments.
     */
    initTopology() {
        this.attGeometries = [];
        this.allIndices = [];
        let totalVerts = 0;

        for (let sIdx = 0; sIdx < this.slots.length; sIdx++) {
            const slot = this.slots[sIdx];
            const slotName = slot.name;

            // Collect all unique renderable attachments used by this slot across all skins
            const geoBySig = new Map();

            for (const [skinName, skinAtts] of this.skins.entries()) {
                if (!skinAtts || !skinAtts[slotName]) continue;
                for (const [attKey, attDef] of Object.entries(skinAtts[slotName])) {
                    if (!attDef) continue;
                    const type = attDef.type || 'region';
                    // Skip non-renderable attachments (boundingbox, path, point, clipping)
                    if (!RENDERABLE_ATT_TYPES.has(type)) continue;

                    const resolvedName = attDef.name || attKey;
                    const geomDef = type === 'linkedmesh' ? this.resolveMeshGeometry(slotName, attDef) : attDef;

                    let vc = 4;
                    let tris = [0, 1, 2, 2, 3, 0];
                    if (type === 'mesh' || type === 'linkedmesh') {
                        vc = (geomDef.uvs || []).length / 2;
                        tris = geomDef.triangles || [];
                        if (vc <= 0 || tris.length === 0) continue;
                    }

                    const sig = `${resolvedName}::${type === 'region' ? 'region' : 'mesh'}::${vc}::${tris.join(',')}`;
                    let existing = geoBySig.get(sig);
                    if (existing) {
                        existing.skinNames.add(skinName);
                        existing.attKeys.add(attKey);
                        continue;
                    }

                    const startVert = totalVerts;
                    for (let t = 0; t < tris.length; t++) {
                        this.allIndices.push(startVert + tris[t]);
                    }

                    const geo = {
                        slotName,
                        slotIndex: sIdx,
                        boneIndex: slot.boneIndex,
                        attName: resolvedName,
                        attKeys: new Set([attKey]),
                        skinNames: new Set([skinName]),
                        attDef,
                        geomDef,
                        type,
                        isMesh: type === 'mesh' || type === 'linkedmesh',
                        startVert,
                        vertCount: vc,
                        triangles: tris,
                    };
                    geoBySig.set(sig, geo);
                    this.attGeometries.push(geo);

                    totalVerts += vc;
                }
            }
        }

        this.totalVerts = totalVerts;
        this.sharedIndices = new Uint16Array(this.allIndices);

        // Group attachment geometries by slotName for dynamic drawOrder index generation
        this.slotGeometries = new Map();
        for (const geo of this.attGeometries) {
            if (!this.slotGeometries.has(geo.slotName)) {
                this.slotGeometries.set(geo.slotName, []);
            }
            this.slotGeometries.get(geo.slotName).push(geo);
        }
    }

    createDrawOrderRegistry() {
        const drawOrderMap = new Map();
        const drawOrders = [];
        const frameDrawOrders = [];
        const slotGeos = this.slotGeometries;

        const register = (slotNames) => {
            const sig = slotNames.join(',');
            let entry = drawOrderMap.get(sig);
            if (!entry) {
                const indices = [];
                for (const sName of slotNames) {
                    const geos = slotGeos.get(sName);
                    if (geos) {
                        for (const geo of geos) {
                            for (let t = 0; t < geo.triangles.length; t++) {
                                indices.push(geo.startVert + geo.triangles[t]);
                            }
                        }
                    }
                }
                const id = drawOrders.length;
                entry = { id, indices: new Uint16Array(indices) };
                drawOrderMap.set(sig, entry);
                drawOrders.push(entry.indices);
            }
            return entry.id;
        };

        // Setup pose is always order ID 0
        register(this.slots.map(s => s.name));

        return {
            register,
            drawOrders,
            frameDrawOrders,
        };
    }

    getDrawOrderAtTime(animDef, t) {
        if (!animDef || !animDef.drawOrder || animDef.drawOrder.length === 0) {
            return this.slots.map(s => s.name);
        }
        let activeOffsets = null;
        for (let i = animDef.drawOrder.length - 1; i >= 0; i--) {
            const kf = animDef.drawOrder[i];
            const kfTime = kf.time || 0;
            if (t >= kfTime) {
                activeOffsets = kf.offsets;
                break;
            }
        }
        if (!activeOffsets || activeOffsets.length === 0) {
            return this.slots.map(s => s.name);
        }

        const slotCount = this.slots.length;
        const drawOrder = new Array(slotCount).fill(-1);
        const unchanged = [];

        let originalIndex = 0;
        for (const off of activeOffsets) {
            const slotIndex = this.slots.findIndex(s => s.name === off.slot);
            if (slotIndex === -1) continue;
            while (originalIndex !== slotIndex) {
                unchanged.push(originalIndex++);
            }
            const targetIdx = originalIndex + (off.offset || 0);
            if (targetIdx >= 0 && targetIdx < slotCount) {
                drawOrder[targetIdx] = originalIndex;
            }
            originalIndex++;
        }
        while (originalIndex < slotCount) {
            unchanged.push(originalIndex++);
        }
        let unchangedIdx = unchanged.length - 1;
        for (let i = slotCount - 1; i >= 0; i--) {
            if (drawOrder[i] === -1) {
                drawOrder[i] = unchanged[unchangedIdx--];
            }
        }
        return drawOrder.map(idx => this.slots[idx].name);
    }

    getAttachment(slotName, attachmentName, skinName = this.skinName) {
        if (!attachmentName) return null;
        const activeSkin = this.skins.get(skinName);
        if (activeSkin && activeSkin[slotName] && activeSkin[slotName][attachmentName]) {
            return activeSkin[slotName][attachmentName];
        }
        const defSkin = this.skins.get('default');
        if (defSkin && defSkin[slotName] && defSkin[slotName][attachmentName]) {
            return defSkin[slotName][attachmentName];
        }
        return null;
    }

    async bake() {
        if (this.options && this.options.forceJs) {
            return this.bakeWithJs();
        }
        const runtimeVersion = this.spineVersion.runtimeFamily;
        const wasmDir = resolveSpineWasmDir(runtimeVersion);
        if (wasmDir && this.spineJsonPath) {
            try {
                return await this.bakeWithWasm(wasmDir, runtimeVersion);
            } catch (err) {
                console.warn(`[SpineBaker] Spine ${runtimeVersion} WASM baking failed, falling back to pure JS engine:`, err.message);
            }
        }
        return this.bakeWithJs();
    }

    /**
     * Primary High-Precision Engine: Cocos Creator's official Spine 3.8 / 4.2 C++ WebAssembly runtime
     */
    async bakeWithWasm(wasmDir, runtimeVersion = '3.8') {
        const is42 = runtimeVersion === '4.2';
        const wasmBinaryPath = path.join(wasmDir, 'spine.wasm');
        const wasmJsPath = path.join(wasmDir, 'spine.wasm.js');
        const wasmBinary = fs.readFileSync(wasmBinaryPath);

        let factory;
        const jsCodeRaw = fs.readFileSync(wasmJsPath, 'utf8');
        if (/export\s+default\s+spineWasm\s*;?/.test(jsCodeRaw)) {
            const jsCode = jsCodeRaw.replace(/export\s+default\s+spineWasm\s*;?/, 'module.exports = spineWasm;');
            const m = { exports: {} };
            const fn = new Function('module', 'exports', 'require', '__dirname', '__filename', jsCode);
            fn(m, m.exports, require, path.dirname(wasmJsPath), wasmJsPath);
            factory = m.exports;
        } else {
            const loaded = require(wasmJsPath);
            factory = loaded && loaded.default ? loaded.default : loaded;
        }

        if (!factory) {
            throw new Error(`Failed to load Spine ${runtimeVersion} WASM factory`);
        }

        const spine = await factory({ wasmBinary });
        spine.SpineWasmUtil.spineWasmInit();

        const tempUuid = `__pts_spine_bake_${Date.now()}__`;
        let skelData = null;
        let instance = null;
        let regVec = null;
        const meshVecMap = new Map();

        try {
            const jsonStr = fs.readFileSync(this.spineJsonPath, 'utf8');
            let atlasStr = '';
            if (this.atlasPath && fs.existsSync(this.atlasPath)) {
                atlasStr = fs.readFileSync(this.atlasPath, 'utf8');
            } else if (this.atlas && this.atlas.rawText) {
                atlasStr = this.atlas.rawText;
            }

            const atlasPageNames = [];
            if (this.atlas && this.atlas.pages) {
                for (const page of this.atlas.pages) atlasPageNames.push(page.name);
            }
            if (atlasPageNames.length === 0) {
                const defaultPage = `${path.basename(this.spineJsonPath, path.extname(this.spineJsonPath))}.png`;
                atlasPageNames.push(defaultPage);
            }

            skelData = spine.SpineWasmUtil.createSpineSkeletonDataWithJson(jsonStr, atlasStr, atlasPageNames, atlasPageNames);
            if (!skelData) {
                throw new Error(`Spine ${runtimeVersion} WASM failed to parse skeleton JSON`);
            }
            spine.SpineWasmUtil.registerSpineSkeletonDataWithUUID(skelData, tempUuid);

            const hasPhysics = is42 && Array.isArray(this.skeleton.physics) && this.skeleton.physics.length > 0;
            let skeleton = null;
            let cachedSlots = new Map();

            const createFreshInstance = (skinName) => {
                if (instance) {
                    instance.destroy();
                    instance = null;
                }
                instance = new spine.SkeletonInstance();
                instance.isCache = true;
                skeleton = instance.initSkeleton(skelData);
                applySkin(skinName);
                cachedSlots = new Map();
                for (const s of this.slots) {
                    const wasmSlot = skeleton.findSlot(s.name);
                    if (wasmSlot) cachedSlots.set(s.name, wasmSlot);
                }
            };

            const applySkin = (skinName) => {
                if (!skeleton) return;
                if (skinName && skinName !== 'default') {
                    skeleton.setSkinByName(skinName);
                } else if (skelData.defaultSkin) {
                    skeleton.setSkin(skelData.defaultSkin);
                } else {
                    try { skeleton.setSkinByName('default'); } catch (e) {}
                }
                skeleton.setSlotsToSetupPose();
            };

            const skinNames = this.getSkinNames();
            const skinList = [];
            const frames = [];
            const eventList = [];
            let globalFrameOffset = 0;
            const doRegistry = this.createDrawOrderRegistry();

            regVec = new spine.SPVectorFloat();
            regVec.resize(8, 0);

            const animationNames = Object.keys(this.skeleton.animations || {});

            if (!hasPhysics) {
                createFreshInstance(skinNames[0] || 'default');
            }

            for (let sIdx = 0; sIdx < skinNames.length; sIdx++) {
                const skinName = skinNames[sIdx];
                if (!hasPhysics) {
                    applySkin(skinName);
                }

                const skinStartFrame = globalFrameOffset;
                const skinAnimList = [];

                for (const animName of animationNames) {
                    const animDef = this.skeleton.animations[animName];
                    const wasmAnim = skelData.findAnimation(animName);
                    const duration = wasmAnim ? wasmAnim.duration : this.getAnimationDuration(animDef);
                    const frameCount = Math.max(1, Math.round(duration * this.fps)) + (duration > 0 ? 1 : 0);
                    const dt = frameCount > 1 ? duration / (frameCount - 1) : 0;
                    const animStartFrame = globalFrameOffset;

                    // Collect events only once on first skin pass
                    if (sIdx === 0 && animDef && animDef.events) {
                        for (const ev of animDef.events) {
                            const evFrame = Math.round((ev.time || 0) * this.fps);
                            eventList.push({
                                name: ev.name,
                                frame: animStartFrame + evFrame,
                                time: ev.time || 0,
                                intValue: ev.int || 0,
                                floatValue: ev.float || 0,
                                stringValue: ev.string || '',
                            });
                        }
                    }

                    if (hasPhysics) {
                        // Recreate SkeletonInstance so C++ initSkeleton runs Physics_Reset cleanly per animation
                        createFreshInstance(skinName);
                    } else {
                        const animState = instance.getAnimationState ? instance.getAnimationState() : null;
                        if (animState && typeof animState.clearTracks === 'function') {
                            animState.clearTracks();
                        }
                        skeleton.setToSetupPose();
                    }
                    instance.setAnimation(0, animName, false);

                    for (let f = 0; f < frameCount; f++) {
                        if (f > 0) instance.updateAnimation(dt);
                        else instance.updateAnimation(0);

                        // In Cocos 3.8.8 Spine 4.2 WASM, Skeleton.updateWorldTransform(Physics) is unbound;
                        // SkeletonInstance.updateRenderData() runs C++ _skeleton->updateWorldTransform(Physics_Update).
                        if (is42) {
                            instance.updateRenderData();
                        } else {
                            skeleton.updateWorldTransform();
                        }

                        const drawOrder = skeleton.getDrawOrder();
                        const doSlotNames = [];
                        const doSize = drawOrder.size();
                        for (let i = 0; i < doSize; i++) {
                            doSlotNames.push(drawOrder.get(i).data.name);
                        }
                        const doId = doRegistry.register(doSlotNames);
                        doRegistry.frameDrawOrders.push(doId);

                        const pos = new Float32Array(this.totalVerts * 2);
                        const uvs = new Float32Array(this.totalVerts * 2);
                        const cols = new Uint32Array(this.totalVerts);

                        const skelColor = skeleton.color;
                        const kr = skelColor ? skelColor.r : 1;
                        const kg = skelColor ? skelColor.g : 1;
                        const kb = skelColor ? skelColor.b : 1;
                        const ka = skelColor ? skelColor.a : 1;

                        for (const geo of this.attGeometries) {
                            const slot = cachedSlots.get(geo.slotName) || skeleton.findSlot(geo.slotName);
                            const boneActive = slot && slot.bone ? slot.bone.active !== false : true;
                            const activeAtt = (slot && boneActive) ? slot.getAttachment() : null;

                            let isActive = false;
                            if (activeAtt && activeAtt.name === geo.attName && typeof activeAtt.getUVs === 'function') {
                                const activeVertLen = activeAtt.worldVerticesLength || 0;
                                const activeIsMesh = activeVertLen > 0;
                                if (activeIsMesh === geo.isMesh && (!activeIsMesh || (activeVertLen >> 1) === geo.vertCount)) {
                                    isActive = geo.skinNames.has(skinName) || geo.skinNames.has('default');
                                }
                            }

                            if (isActive) {
                                const sr = slot.color.r, sg = slot.color.g, sb = slot.color.b, sa = slot.color.a;
                                const attCol = activeAtt.color;
                                const ar = attCol ? attCol.r : 1;
                                const ag = attCol ? attCol.g : 1;
                                const ab = attCol ? attCol.b : 1;
                                const aa = attCol ? attCol.a : 1;
                                const cr = Math.round(clamp(kr * sr * ar, 0, 1) * 255);
                                const cg = Math.round(clamp(kg * sg * ag, 0, 1) * 255);
                                const cb = Math.round(clamp(kb * sb * ab, 0, 1) * 255);
                                const ca = Math.round(clamp(ka * sa * aa, 0, 1) * 255);
                                const packedCol = ((cr & 0xff) | ((cg & 0xff) << 8) | ((cb & 0xff) << 16) | ((ca & 0xff) << 24)) >>> 0;

                                if (geo.isMesh) {
                                    const wvl = activeAtt.worldVerticesLength;
                                    let mVec = meshVecMap.get(wvl);
                                    if (!mVec) {
                                        mVec = new spine.SPVectorFloat();
                                        mVec.resize(wvl, 0);
                                        meshVecMap.set(wvl, mVec);
                                    }
                                    // Compute vertices BEFORE getUVs() so Spine 4.2 Sequence attachments update UVs first
                                    activeAtt.computeWorldVertices(slot, 0, wvl, mVec, 0, 2);
                                    const attUVs = activeAtt.getUVs();
                                    for (let v = 0; v < geo.vertCount; v++) {
                                        const dst = (geo.startVert + v) * 2;
                                        pos[dst] = mVec.get(v * 2);
                                        pos[dst + 1] = mVec.get(v * 2 + 1);
                                        uvs[dst] = attUVs.get(v * 2);
                                        uvs[dst + 1] = attUVs.get(v * 2 + 1);
                                        cols[geo.startVert + v] = packedCol;
                                    }
                                } else {
                                    // Spine 4.2 RegionAttachment.computeWorldVertices takes Slot; 3.8 takes Bone
                                    if (is42) {
                                        activeAtt.computeWorldVertices(slot, regVec, 0, 2);
                                    } else {
                                        activeAtt.computeWorldVertices(slot.bone, regVec, 0, 2);
                                    }
                                    const attUVs = activeAtt.getUVs();
                                    for (let v = 0; v < 4; v++) {
                                        const dst = (geo.startVert + v) * 2;
                                        pos[dst] = regVec.get(v * 2);
                                        pos[dst + 1] = regVec.get(v * 2 + 1);
                                        uvs[dst] = attUVs.get(v * 2);
                                        uvs[dst + 1] = attUVs.get(v * 2 + 1);
                                        cols[geo.startVert + v] = packedCol;
                                    }
                                }
                            } else {
                                const bx = slot && slot.bone ? slot.bone.worldX : 0;
                                const by = slot && slot.bone ? slot.bone.worldY : 0;
                                for (let v = 0; v < geo.vertCount; v++) {
                                    const dst = (geo.startVert + v) * 2;
                                    pos[dst] = bx;
                                    pos[dst + 1] = by;
                                    uvs[dst] = 0;
                                    uvs[dst + 1] = 0;
                                    cols[geo.startVert + v] = 0;
                                }
                            }
                        }

                        frames.push({ positions: pos, uvs, colors: cols });
                    }

                    skinAnimList.push({
                        name: animName,
                        startFrame: animStartFrame,
                        frameCount,
                        duration: duration > 0 ? duration : 1 / this.fps,
                        fps: this.fps,
                        loop: true,
                    });
                    globalFrameOffset += frameCount;
                }

                skinList.push({
                    name: skinName,
                    startFrame: skinStartFrame,
                    frameCount: globalFrameOffset - skinStartFrame,
                    animations: skinAnimList,
                });
            }

            const encoded = FastSpineBinary.encode({
                fps: this.fps,
                vertexCountPerFrame: this.totalVerts,
                indices: this.sharedIndices,
                frames,
                animations: skinList.length > 0 ? skinList[0].animations : [],
                skins: skinList,
                events: eventList,
                drawOrders: doRegistry.drawOrders,
                frameDrawOrders: doRegistry.frameDrawOrders,
                flags: 0,
            });

            const metadata = {
                fps: this.fps,
                totalFrames: frames.length,
                vertexCountPerFrame: this.totalVerts,
                indexCount: this.sharedIndices.length,
                animations: skinList.length > 0 ? skinList[0].animations : [],
                events: eventList,
                skins: skinNames,
                skinDetails: skinList.map(s => ({
                    name: s.name,
                    startFrame: s.startFrame,
                    frameCount: s.frameCount,
                    animationsCount: s.animations.length,
                })),
                binarySize: encoded.length,
                bonesCount: this.bones.length,
                slotsCount: this.slots.length,
                spineVersion: this.spineVersion.raw,
                runtimeFamily: runtimeVersion,
                engine: `SpineWasm ${runtimeVersion}`,
            };

            return {
                buffer: encoded,
                metadata,
            };
        } finally {
            try { if (regVec) regVec.delete(); } catch (e) {}
            for (const mv of meshVecMap.values()) {
                try { mv.delete(); } catch (e) {}
            }
            try { if (instance) instance.destroy(); } catch (e) {}
            try { if (skelData) spine.SpineWasmUtil.destroySpineSkeletonDataWithUUID(tempUuid); } catch (e) {}
            try { spine.SpineWasmUtil.spineWasmDestroy(); } catch (e) {}
        }
    }

    /**
     * Fallback Pure JS Engine supporting both Spine 3.8 and Spine 4.x JSON & Atlas formats
     */
    bakeWithJs() {
        const skinNames = this.getSkinNames();
        const skinList = [];
        const frames = [];
        const eventList = [];
        let globalFrameOffset = 0;
        const doRegistry = this.createDrawOrderRegistry();

        const animationNames = Object.keys(this.skeleton.animations || {});

        for (let sIdx = 0; sIdx < skinNames.length; sIdx++) {
            const skinName = skinNames[sIdx];
            this.setSkin(skinName);

            const skinStartFrame = globalFrameOffset;
            const skinAnimList = [];

            for (const animName of animationNames) {
                const animDef = this.skeleton.animations[animName];
                const duration = this.getAnimationDuration(animDef);
                const frameCount = Math.max(1, Math.round(duration * this.fps)) + (duration > 0 ? 1 : 0);
                const dt = frameCount > 1 ? duration / (frameCount - 1) : 0;
                const animStartFrame = globalFrameOffset;

                if (sIdx === 0 && animDef && animDef.events) {
                    for (const ev of animDef.events) {
                        const evFrame = Math.round((ev.time || 0) * this.fps);
                        eventList.push({
                            name: ev.name,
                            frame: animStartFrame + evFrame,
                            time: ev.time || 0,
                            intValue: ev.int || 0,
                            floatValue: ev.float || 0,
                            stringValue: ev.string || '',
                        });
                    }
                }

                for (let f = 0; f < frameCount; f++) {
                    const t = f * dt;
                    this.resetPose();
                    this.applyAnimationAtTime(animDef, t);
                    this.updateWorldTransforms();

                    const doSlotNames = this.getDrawOrderAtTime(animDef, t);
                    const doId = doRegistry.register(doSlotNames);
                    doRegistry.frameDrawOrders.push(doId);

                    const pos = new Float32Array(this.totalVerts * 2);
                    const uvs = new Float32Array(this.totalVerts * 2);
                    const cols = new Uint32Array(this.totalVerts);

                    for (const geo of this.attGeometries) {
                        const slot = this.slots[geo.slotIndex];
                        const bone = this.bones[slot.boneIndex];
                        const isActive = !!slot.attachment &&
                            (geo.attKeys.has(slot.attachment) || slot.attachment === geo.attName) &&
                            (geo.skinNames.has(skinName) || geo.skinNames.has('default'));

                        if (isActive) {
                            const att = geo.attDef;
                            const geomDef = geo.geomDef || att;
                            const attColor = parseHexColor(att.color);
                            const finalColor = {
                                r: slot.color.r * attColor.r,
                                g: slot.color.g * attColor.g,
                                b: slot.color.b * attColor.b,
                                a: slot.color.a * attColor.a,
                            };
                            const packedColor = packColorRGBA8(finalColor.r, finalColor.g, finalColor.b, finalColor.a);
                            const regionName = att.path || att.name || geo.attName;
                            const region = this.atlas ? this.atlas.findRegion(regionName) : null;

                            if (!geo.isMesh) {
                                const w = (att.width || (region ? (region.originalWidth || region.width) : 50)) * 0.5 * (att.scaleX !== undefined ? att.scaleX : 1);
                                const h = (att.height || (region ? (region.originalHeight || region.height) : 50)) * 0.5 * (att.scaleY !== undefined ? att.scaleY : 1);
                                const attRot = (att.rotation || 0) * DEG_TO_RAD;
                                const cos = Math.cos(attRot);
                                const sin = Math.sin(attRot);
                                const attX = att.x || 0;
                                const attY = att.y || 0;

                                const localCorners = [
                                    { x: -w * cos - -h * sin + attX, y: -w * sin + -h * cos + attY },
                                    { x:  w * cos - -h * sin + attX, y:  w * sin + -h * cos + attY },
                                    { x:  w * cos -  h * sin + attX, y:  w * sin +  h * cos + attY },
                                    { x: -w * cos -  h * sin + attX, y: -w * sin +  h * cos + attY },
                                ];

                                const ru = region ? region.u : 0;
                                const rv = region ? region.v : 0;
                                const ru2 = region ? region.u2 : 1;
                                const rv2 = region ? region.v2 : 1;
                                const deg = region ? region.degrees : 0;
                                let quadUVs;
                                if (deg === 90) {
                                    quadUVs = [ru2, rv2, ru2, rv, ru, rv, ru, rv2];
                                } else if (deg === 180) {
                                    quadUVs = [ru2, rv, ru, rv, ru, rv2, ru2, rv2];
                                } else if (deg === 270) {
                                    quadUVs = [ru, rv, ru, rv2, ru2, rv2, ru2, rv];
                                } else {
                                    quadUVs = [ru, rv2, ru2, rv2, ru2, rv, ru, rv];
                                }

                                for (let c = 0; c < 4; c++) {
                                    const lc = localCorners[c];
                                    const wx = lc.x * bone.a + lc.y * bone.b + bone.tx;
                                    const wy = lc.x * bone.c + lc.y * bone.d + bone.ty;
                                    const dst = (geo.startVert + c) * 2;
                                    pos[dst] = wx;
                                    pos[dst + 1] = wy;
                                    uvs[dst] = quadUVs[c * 2];
                                    uvs[dst + 1] = quadUVs[c * 2 + 1];
                                    cols[geo.startVert + c] = packedColor;
                                }
                            } else {
                                // Mesh / LinkedMesh
                                const meshUvs = geomDef.uvs || [];
                                const meshVertices = geomDef.vertices || [];
                                const vertCount = geo.vertCount;
                                const ru = region ? region.u : 0;
                                const rv = region ? region.v : 0;
                                const ru2 = region ? region.u2 : 1;
                                const rv2 = region ? region.v2 : 1;
                                const rw = ru2 - ru;
                                const rh = rv2 - rv;
                                const deg = region ? region.degrees : 0;
                                const isWeighted = meshVertices.length > meshUvs.length;

                                let vIdx = 0;
                                for (let v = 0; v < vertCount; v++) {
                                    let wx = 0;
                                    let wy = 0;
                                    if (!isWeighted) {
                                        const px = meshVertices[v * 2] || 0;
                                        const py = meshVertices[v * 2 + 1] || 0;
                                        wx = px * bone.a + py * bone.b + bone.tx;
                                        wy = px * bone.c + py * bone.d + bone.ty;
                                    } else {
                                        const boneCount = meshVertices[vIdx++];
                                        for (let b = 0; b < boneCount; b++) {
                                            const bIdx = meshVertices[vIdx++];
                                            const px = meshVertices[vIdx++];
                                            const py = meshVertices[vIdx++];
                                            const weight = meshVertices[vIdx++];
                                            const wb = this.bones[bIdx];
                                            if (wb) {
                                                wx += (px * wb.a + py * wb.b + wb.tx) * weight;
                                                wy += (px * wb.c + py * wb.d + wb.ty) * weight;
                                            }
                                        }
                                    }
                                    const dst = (geo.startVert + v) * 2;
                                    pos[dst] = wx;
                                    pos[dst + 1] = wy;
                                    const mu = meshUvs[v * 2];
                                    const mv = meshUvs[v * 2 + 1];
                                    let fu, fv;
                                    if (deg === 90) {
                                        fu = ru + mv * rw;
                                        fv = rv2 - mu * rh;
                                    } else if (deg === 180) {
                                        fu = ru2 - mu * rw;
                                        fv = rv2 - mv * rh;
                                    } else if (deg === 270) {
                                        fu = ru2 - mv * rw;
                                        fv = rv + mu * rh;
                                    } else {
                                        fu = ru + mu * rw;
                                        fv = rv + mv * rh;
                                    }
                                    uvs[dst] = fu;
                                    uvs[dst + 1] = fv;
                                    cols[geo.startVert + v] = packedColor;
                                }
                            }
                        } else {
                            for (let v = 0; v < geo.vertCount; v++) {
                                const dst = (geo.startVert + v) * 2;
                                pos[dst] = bone.tx;
                                pos[dst + 1] = bone.ty;
                                uvs[dst] = 0;
                                uvs[dst + 1] = 0;
                                cols[geo.startVert + v] = 0;
                            }
                        }
                    }

                    frames.push({ positions: pos, uvs, colors: cols });
                }

                skinAnimList.push({
                    name: animName,
                    startFrame: animStartFrame,
                    frameCount,
                    duration: duration > 0 ? duration : 1 / this.fps,
                    fps: this.fps,
                    loop: true,
                });
                globalFrameOffset += frameCount;
            }

            skinList.push({
                name: skinName,
                startFrame: skinStartFrame,
                frameCount: globalFrameOffset - skinStartFrame,
                animations: skinAnimList,
            });
        }

        const encoded = FastSpineBinary.encode({
            fps: this.fps,
            vertexCountPerFrame: this.totalVerts,
            indices: this.sharedIndices,
            frames,
            animations: skinList.length > 0 ? skinList[0].animations : [],
            skins: skinList,
            events: eventList,
            drawOrders: doRegistry.drawOrders,
            frameDrawOrders: doRegistry.frameDrawOrders,
            flags: 0,
        });

        const metadata = {
            fps: this.fps,
            totalFrames: frames.length,
            vertexCountPerFrame: this.totalVerts,
            indexCount: this.sharedIndices.length,
            animations: skinList.length > 0 ? skinList[0].animations : [],
            events: eventList,
            skins: skinNames,
            skinDetails: skinList.map(s => ({
                name: s.name,
                startFrame: s.startFrame,
                frameCount: s.frameCount,
                animationsCount: s.animations.length,
            })),
            binarySize: encoded.length,
            bonesCount: this.bones.length,
            slotsCount: this.slots.length,
            spineVersion: this.spineVersion.raw,
            runtimeFamily: this.spineVersion.runtimeFamily,
            engine: `PureJS (${this.isV4 ? '4.x' : '3.8'})`,
        };

        return {
            buffer: encoded,
            metadata,
        };
    }

    getAnimationDuration(animDef) {
        if (!animDef) return 0;
        let maxTime = 0;
        const scanKeyframes = (list) => {
            if (!Array.isArray(list)) return;
            for (const kf of list) {
                if (kf && kf.time && kf.time > maxTime) maxTime = kf.time;
            }
        };
        const scanTimelineMap = (map) => {
            if (!map || typeof map !== 'object') return;
            for (const group of Object.values(map)) {
                if (Array.isArray(group)) {
                    scanKeyframes(group);
                } else if (group && typeof group === 'object') {
                    for (const tl of Object.values(group)) {
                        scanKeyframes(tl);
                    }
                }
            }
        };

        scanTimelineMap(animDef.bones);
        scanTimelineMap(animDef.slots);
        scanTimelineMap(animDef.ik);
        scanTimelineMap(animDef.transform);
        scanTimelineMap(animDef.path);
        scanTimelineMap(animDef.physics);
        scanKeyframes(animDef.drawOrder);
        scanKeyframes(animDef.events);

        // Spine 3.8 deform & Spine 4.x attachments timelines
        const attachMap = animDef.attachments || animDef.deform;
        if (attachMap && typeof attachMap === 'object') {
            for (const skinObj of Object.values(attachMap)) {
                if (!skinObj || typeof skinObj !== 'object') continue;
                for (const slotObj of Object.values(skinObj)) {
                    if (!slotObj || typeof slotObj !== 'object') continue;
                    for (const attObj of Object.values(slotObj)) {
                        if (Array.isArray(attObj)) {
                            scanKeyframes(attObj);
                        } else if (attObj && typeof attObj === 'object') {
                            for (const tl of Object.values(attObj)) {
                                scanKeyframes(tl);
                            }
                        }
                    }
                }
            }
        }
        return maxTime;
    }

    resetPose() {
        for (let i = 0; i < this.bones.length; i++) {
            this.bones[i].reset();
        }
        for (let i = 0; i < this.slots.length; i++) {
            this.slots[i].reset();
        }
    }

    applyAnimationAtTime(animDef, t) {
        if (!animDef) return;
        if (animDef.bones) {
            for (const [boneName, timelines] of Object.entries(animDef.bones)) {
                const bone = this.boneMap.get(boneName);
                if (!bone) continue;

                if (timelines.rotate) {
                    const rotProp = this.isV4 ? 'value' : 'angle';
                    const rot = this.interpolateTimelineScalar(timelines.rotate, t, 0, rotProp, 0, !this.isV4);
                    bone.rotation = bone.setupRotation + rot;
                }
                if (timelines.translate) {
                    const pos = this.interpolateTimelineVec2(timelines.translate, t, 0, 0, 'x', 'y', 0, 0);
                    bone.x = bone.setupX + pos.x;
                    bone.y = bone.setupY + pos.y;
                }
                if (timelines.translatex) {
                    bone.x = bone.setupX + this.interpolateTimelineScalar(timelines.translatex, t, 0, 'value', 0, false);
                }
                if (timelines.translatey) {
                    bone.y = bone.setupY + this.interpolateTimelineScalar(timelines.translatey, t, 0, 'value', 0, false);
                }
                if (timelines.scale) {
                    const sc = this.interpolateTimelineVec2(timelines.scale, t, 1, 1, 'x', 'y', 1, 1);
                    bone.scaleX = bone.setupScaleX * sc.x;
                    bone.scaleY = bone.setupScaleY * sc.y;
                }
                if (timelines.scalex) {
                    bone.scaleX = bone.setupScaleX * this.interpolateTimelineScalar(timelines.scalex, t, 1, 'value', 1, false);
                }
                if (timelines.scaley) {
                    bone.scaleY = bone.setupScaleY * this.interpolateTimelineScalar(timelines.scaley, t, 1, 'value', 1, false);
                }
                if (timelines.shear) {
                    const sh = this.interpolateTimelineVec2(timelines.shear, t, 0, 0, 'x', 'y', 0, 0);
                    bone.shearX = bone.setupShearX + sh.x;
                    bone.shearY = bone.setupShearY + sh.y;
                }
                if (timelines.shearx) {
                    bone.shearX = bone.setupShearX + this.interpolateTimelineScalar(timelines.shearx, t, 0, 'value', 0, false);
                }
                if (timelines.sheary) {
                    bone.shearY = bone.setupShearY + this.interpolateTimelineScalar(timelines.sheary, t, 0, 'value', 0, false);
                }
            }
        }

        if (animDef.slots) {
            for (const [slotName, timelines] of Object.entries(animDef.slots)) {
                const slot = this.slotMap.get(slotName);
                if (!slot) continue;

                if (timelines.attachment) {
                    slot.attachment = this.evaluateAttachmentTimeline(timelines.attachment, t, slot.setupAttachment);
                }
                if (timelines.rgba) {
                    slot.color = this.interpolateColorTimeline(timelines.rgba, t, slot.setupColor, 'rgba');
                } else if (timelines.color) {
                    slot.color = this.interpolateColorTimeline(timelines.color, t, slot.setupColor, 'color');
                } else if (timelines.rgb) {
                    const rgb = this.interpolateColorTimeline(timelines.rgb, t, slot.setupColor, 'rgb');
                    slot.color.r = rgb.r;
                    slot.color.g = rgb.g;
                    slot.color.b = rgb.b;
                }
                if (timelines.alpha) {
                    slot.color.a = this.interpolateTimelineScalar(timelines.alpha, t, slot.setupColor.a, 'value', 1, false);
                }
            }
        }
    }

    interpolateTimelineScalar(keyframes, t, setupVal, prop = 'value', defVal = 0, wrapAngle = false) {
        if (!keyframes || keyframes.length === 0) return setupVal;
        const t0 = keyframes[0].time !== undefined ? keyframes[0].time : 0;
        if (t < t0) return setupVal;

        const readVal = (kf) => {
            if (kf[prop] !== undefined) return kf[prop];
            if (prop === 'value' && kf.angle !== undefined) return kf.angle;
            if (prop === 'angle' && kf.value !== undefined) return kf.value;
            return defVal;
        };

        const last = keyframes[keyframes.length - 1];
        const tLast = last.time !== undefined ? last.time : 0;
        if (t >= tLast) {
            return readVal(last);
        }

        for (let i = 0; i < keyframes.length - 1; i++) {
            const kf1 = keyframes[i];
            const kf2 = keyframes[i + 1];
            const t1 = kf1.time !== undefined ? kf1.time : 0;
            const t2 = kf2.time !== undefined ? kf2.time : 0;
            if (t >= t1 && t <= t2) {
                const v1 = readVal(kf1);
                const v2 = readVal(kf2);
                if (this.isV4) {
                    return evaluateChannel4(kf1, kf2, v1, v2, t, 0);
                }
                const alpha = evaluateTimelineAlpha38(kf1, kf2, t);
                if (wrapAngle) {
                    let diff = v2 - v1;
                    diff = diff - Math.floor((diff + 180) / 360) * 360;
                    return v1 + diff * alpha;
                }
                return v1 + (v2 - v1) * alpha;
            }
        }
        return setupVal;
    }

    interpolateTimelineVec2(keyframes, t, setupX, setupY, propX = 'x', propY = 'y', defX = 0, defY = 0) {
        if (!keyframes || keyframes.length === 0) return { x: setupX, y: setupY };
        const t0 = keyframes[0].time !== undefined ? keyframes[0].time : 0;
        if (t < t0) return { x: setupX, y: setupY };

        const last = keyframes[keyframes.length - 1];
        const tLast = last.time !== undefined ? last.time : 0;
        if (t >= tLast) {
            return {
                x: last[propX] !== undefined ? last[propX] : defX,
                y: last[propY] !== undefined ? last[propY] : defY,
            };
        }

        for (let i = 0; i < keyframes.length - 1; i++) {
            const kf1 = keyframes[i];
            const kf2 = keyframes[i + 1];
            const t1 = kf1.time !== undefined ? kf1.time : 0;
            const t2 = kf2.time !== undefined ? kf2.time : 0;
            if (t >= t1 && t <= t2) {
                const x1 = kf1[propX] !== undefined ? kf1[propX] : defX;
                const y1 = kf1[propY] !== undefined ? kf1[propY] : defY;
                const x2 = kf2[propX] !== undefined ? kf2[propX] : defX;
                const y2 = kf2[propY] !== undefined ? kf2[propY] : defY;
                if (this.isV4) {
                    return {
                        x: evaluateChannel4(kf1, kf2, x1, x2, t, 0),
                        y: evaluateChannel4(kf1, kf2, y1, y2, t, 1),
                    };
                }
                const alpha = evaluateTimelineAlpha38(kf1, kf2, t);
                return {
                    x: x1 + (x2 - x1) * alpha,
                    y: y1 + (y2 - y1) * alpha,
                };
            }
        }
        return { x: setupX, y: setupY };
    }

    evaluateAttachmentTimeline(keyframes, t, setupAttachment) {
        if (!keyframes || keyframes.length === 0) return setupAttachment;
        const t0 = keyframes[0].time !== undefined ? keyframes[0].time : 0;
        if (t < t0) return setupAttachment;
        let activeName = setupAttachment;
        for (let i = 0; i < keyframes.length; i++) {
            const kfTime = keyframes[i].time !== undefined ? keyframes[i].time : 0;
            if (t >= kfTime) {
                activeName = keyframes[i].name !== undefined ? keyframes[i].name : null;
            } else {
                break;
            }
        }
        return activeName;
    }

    interpolateColorTimeline(keyframes, t, setupColor, mode = 'color') {
        if (!keyframes || keyframes.length === 0) return { ...setupColor };
        const t0 = keyframes[0].time !== undefined ? keyframes[0].time : 0;
        if (t < t0) return { ...setupColor };
        const last = keyframes[keyframes.length - 1];
        const tLast = last.time !== undefined ? last.time : 0;
        if (t >= tLast) {
            return parseHexColor(last.color);
        }

        for (let i = 0; i < keyframes.length - 1; i++) {
            const kf1 = keyframes[i];
            const kf2 = keyframes[i + 1];
            const t1 = kf1.time !== undefined ? kf1.time : 0;
            const t2 = kf2.time !== undefined ? kf2.time : 0;
            if (t >= t1 && t <= t2) {
                const c1 = parseHexColor(kf1.color);
                const c2 = parseHexColor(kf2.color);
                if (this.isV4 && (mode === 'rgba' || mode === 'rgb')) {
                    return {
                        r: clamp(evaluateChannel4(kf1, kf2, c1.r, c2.r, t, 0), 0, 1),
                        g: clamp(evaluateChannel4(kf1, kf2, c1.g, c2.g, t, 1), 0, 1),
                        b: clamp(evaluateChannel4(kf1, kf2, c1.b, c2.b, t, 2), 0, 1),
                        a: mode === 'rgba'
                            ? clamp(evaluateChannel4(kf1, kf2, c1.a, c2.a, t, 3), 0, 1)
                            : setupColor.a,
                    };
                }
                const alpha = evaluateTimelineAlpha38(kf1, kf2, t);
                return {
                    r: c1.r + (c2.r - c1.r) * alpha,
                    g: c1.g + (c2.g - c1.g) * alpha,
                    b: c1.b + (c2.b - c1.b) * alpha,
                    a: c1.a + (c2.a - c1.a) * alpha,
                };
            }
        }
        return { ...setupColor };
    }

    updateWorldTransforms() {
        for (let i = 0; i < this.bones.length; i++) {
            const bone = this.bones[i];
            const parent = bone.parentIndex >= 0 ? this.bones[bone.parentIndex] : null;
            bone.updateWorldTransform(parent);
        }

        if (this.constraints) {
            for (const c of this.constraints) {
                if (c.type === 'ik') {
                    this.applyIKConstraintSingle(c.data);
                } else if (c.type === 'transform') {
                    this.applyTransformConstraint(c.data);
                }
            }
        }
    }

    updateBoneWorldTransformsRecursive(bone) {
        if (!bone.children) return;
        for (const child of bone.children) {
            child.updateWorldTransform(bone);
            this.updateBoneWorldTransformsRecursive(child);
        }
    }

    applyIKConstraintSingle(ikDef) {
        const targetBone = this.boneMap.get(ikDef.target);
        if (!targetBone) return;
        const targetX = targetBone.tx;
        const targetY = targetBone.ty;
        const mix = ikDef.mix !== undefined ? ikDef.mix : 1;
        if (mix <= 0) return;

        const boneNames = ikDef.bones || [];
        if (boneNames.length === 1) {
            const bone = this.boneMap.get(boneNames[0]);
            if (!bone) return;
            const parent = bone.parentIndex >= 0 ? this.bones[bone.parentIndex] : null;
            const localTarget = parent ? parent.worldToLocal(targetX, targetY) : { x: targetX, y: targetY };
            const targetAngle = Math.atan2(localTarget.y - bone.y, localTarget.x - bone.x) * RAD_TO_DEG;
            const diff = (targetAngle - bone.rotation + 540) % 360 - 180;
            bone.rotation += diff * mix;
            bone.updateWorldTransform(parent);
            this.updateBoneWorldTransformsRecursive(bone);
        } else if (boneNames.length === 2) {
            const parentBone = this.boneMap.get(boneNames[0]);
            const childBone = this.boneMap.get(boneNames[1]);
            if (!parentBone || !childBone) return;
            this._apply2BoneIK(parentBone, childBone, targetX, targetY, ikDef.bendPositive !== false, mix);
            this.updateBoneWorldTransformsRecursive(childBone);
        }
    }

    applyTransformConstraint(tcDef) {
        const target = this.boneMap.get(tcDef.target);
        if (!target) return;

        // Spine 4.x uses mixRotate/mixX/mixY/mixScaleX/mixScaleY/mixShearY; 3.8 uses rotateMix/translateMix/scaleMix/shearMix
        const rotateMix = tcDef.mixRotate !== undefined ? tcDef.mixRotate : (tcDef.rotateMix !== undefined ? tcDef.rotateMix : 1);
        const mixX = tcDef.mixX !== undefined ? tcDef.mixX : (tcDef.translateMix !== undefined ? tcDef.translateMix : 1);
        const mixY = tcDef.mixY !== undefined ? tcDef.mixY : mixX;
        const mixScaleX = tcDef.mixScaleX !== undefined ? tcDef.mixScaleX : (tcDef.scaleMix !== undefined ? tcDef.scaleMix : 1);
        const mixScaleY = tcDef.mixScaleY !== undefined ? tcDef.mixScaleY : mixScaleX;
        const shearMix = tcDef.mixShearY !== undefined ? tcDef.mixShearY : (tcDef.shearMix !== undefined ? tcDef.shearMix : 1);

        const ta = target.a, tb = target.b, tc = target.c, td = target.d;
        const degRadReflect = (ta * td - tb * tc > 0) ? DEG_TO_RAD : -DEG_TO_RAD;
        const offsetRotation = (tcDef.rotation || 0) * degRadReflect;
        const offsetShearY = (tcDef.shearY || 0) * degRadReflect;
        const offsetX = tcDef.x || 0;
        const offsetY = tcDef.y || 0;
        const offsetScaleX = tcDef.scaleX || 0;
        const offsetScaleY = tcDef.scaleY || 0;

        const boneNames = tcDef.bones || [];
        for (const boneName of boneNames) {
            const bone = this.boneMap.get(boneName);
            if (!bone) continue;

            let modified = false;

            if (rotateMix !== 0) {
                const a = bone.a, b = bone.b, c = bone.c, d = bone.d;
                let r = Math.atan2(tc, ta) - Math.atan2(c, a) + offsetRotation;
                if (r > Math.PI) r -= Math.PI * 2;
                else if (r < -Math.PI) r += Math.PI * 2;

                r *= rotateMix;
                const cos = Math.cos(r), sin = Math.sin(r);
                bone.a = cos * a - sin * c;
                bone.b = cos * b - sin * d;
                bone.c = sin * a + cos * c;
                bone.d = sin * b + cos * d;
                modified = true;
            }

            if (mixX !== 0 || mixY !== 0) {
                const tx = ta * offsetX + tb * offsetY + target.tx;
                const ty = tc * offsetX + td * offsetY + target.ty;
                bone.tx += (tx - bone.tx) * mixX;
                bone.ty += (ty - bone.ty) * mixY;
                modified = true;
            }

            if (mixScaleX !== 0 || mixScaleY !== 0) {
                if (mixScaleX !== 0) {
                    let s = Math.sqrt(bone.a * bone.a + bone.c * bone.c);
                    if (s > 0.00001) {
                        s = (s + (Math.sqrt(ta * ta + tc * tc) - s + offsetScaleX) * mixScaleX) / s;
                        bone.a *= s;
                        bone.c *= s;
                    }
                }
                if (mixScaleY !== 0) {
                    let s = Math.sqrt(bone.b * bone.b + bone.d * bone.d);
                    if (s > 0.00001) {
                        s = (s + (Math.sqrt(tb * tb + td * td) - s + offsetScaleY) * mixScaleY) / s;
                        bone.b *= s;
                        bone.d *= s;
                    }
                }
                modified = true;
            }

            if (shearMix !== 0) {
                const b = bone.b, d = bone.d;
                const by = Math.atan2(d, b);
                let r = Math.atan2(td, tb) - Math.atan2(tc, ta) - (by - Math.atan2(bone.c, bone.a));
                if (r > Math.PI) r -= Math.PI * 2;
                else if (r < -Math.PI) r += Math.PI * 2;

                r = by + (r + offsetShearY) * shearMix;
                const s = Math.sqrt(b * b + d * d);
                bone.b = Math.cos(r) * s;
                bone.d = Math.sin(r) * s;
                modified = true;
            }

            if (modified) {
                this.updateBoneWorldTransformsRecursive(bone);
            }
        }
    }

    _apply2BoneIK(parent, child, targetX, targetY, bendPositive, alpha) {
        const l1 = parent.def.length || 0;
        const l2 = child.def.length || 0;
        if (l1 <= 0 || l2 <= 0) return;

        const rootParent = parent.parentIndex >= 0 ? this.bones[parent.parentIndex] : null;
        const localTarget = rootParent ? rootParent.worldToLocal(targetX, targetY) : { x: targetX, y: targetY };

        const dx = localTarget.x - parent.x;
        const dy = localTarget.y - parent.y;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d < 0.00001) return;

        let c2 = (d * d - l1 * l1 - l2 * l2) / (2 * l1 * l2);
        c2 = clamp(c2, -1, 1);
        let a2 = Math.acos(c2);
        if (!bendPositive) a2 = -a2;

        const c1 = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d);
        let a1 = Math.atan2(dy, dx) - Math.acos(clamp(c1, -1, 1));
        if (!bendPositive) a1 = Math.atan2(dy, dx) + Math.acos(clamp(c1, -1, 1));

        const rot1 = a1 * RAD_TO_DEG;
        const rot2 = a2 * RAD_TO_DEG;

        parent.rotation += ((rot1 - parent.rotation + 540) % 360 - 180) * alpha;
        parent.updateWorldTransform(rootParent);

        child.rotation += ((rot2 - child.rotation + 540) % 360 - 180) * alpha;
        child.updateWorldTransform(parent);
    }
}

module.exports = {
    SpineBaker,
    BoneState,
    SlotState,
    resolveSpineWasmDir,
};
