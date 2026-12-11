import { _decorator, UIRenderer, BufferAsset, Texture2D, Material, EventTarget, assetManager, UITransform, CCClass, Asset } from 'cc';
import { EDITOR } from 'cc/env';
import { FastSpineData, FastSpineAnimation, FastSpineEvent, FastSpinePlaybackProgress } from './FastSpineData';
import { fastSpineAssembler } from './FastSpineAssembler';
import { FastSpineBatchManager } from './FastSpineBatchManager';
import { CC_IEnumList } from 'db://pts-core/scripts/interfaces/cc/CC.IEnumable';

const { ccclass, property, executeInEditMode, menu, playOnFocus } = _decorator;

export enum BlendFactor {
    ZERO = 0,
    ONE = 1,
    SRC_ALPHA = 2,
    DST_ALPHA = 3,
    ONE_MINUS_SRC_ALPHA = 4,
    ONE_MINUS_DST_ALPHA = 5,
    SRC_COLOR = 6,
    DST_COLOR = 7,
    ONE_MINUS_SRC_COLOR = 8,
    ONE_MINUS_DST_COLOR = 9,
}

export interface TrackEntry {
    trackIndex: number;
    animation: FastSpineAnimation | null;
    animationName: string;
    loop: boolean;
    delay: number;
    trackTime: number;
    isComplete: boolean;

    // Mixing & Queueing
    mixDuration: number;
    mixTime: number;
    mixingFrom: TrackEntry | null;
    mixingTo: TrackEntry | null;
    next: TrackEntry | null;
    alpha: number;
}

export enum FastSpineEventType {
    START = 'start',
    INTERRUPT = 'interrupt',
    END = 'end',
    DISPOSE = 'dispose',
    COMPLETE = 'complete',
    EVENT = 'event',
}

/**
 * FastSpine is an ultra-fast, drop-in replacement component for sp.Skeleton in Cocos Creator.
 * It renders pre-baked binary vertex frames (.fastspine) with zero bone/matrix CPU calculations
 * and automatic multi-drawcall dynamic batching.
 */
@ccclass('FastSpine')
@menu('Spine/FastSpine')
@executeInEditMode
@playOnFocus
export class FastSpine extends UIRenderer {
    @property({ type: BufferAsset, tooltip: 'Baked .fastspine.bin binary asset' })
    protected _fastSpineData: BufferAsset | null = null;

    @property({ type: BufferAsset, tooltip: 'Baked .fastspine.bin binary asset' })
    public get fastSpineData(): BufferAsset | null {
        return this._fastSpineData;
    }
    public set fastSpineData(val: BufferAsset | null) {
        this._fastSpineData = val;
        this._initData();
        this.onFocusInEditor();
    }

    @property({ type: Texture2D, tooltip: 'Atlas texture page' })
    protected _texture: Texture2D | null = null;

    @property({ type: Texture2D, tooltip: 'Atlas texture page' })
    public get texture(): Texture2D | null {
        return this._texture;
    }
    public set texture(val: Texture2D | null) {
        this._texture = val;
        (this as any).updateMaterial?.();
        FastSpineBatchManager.instance.updateRegistration(this);
    }

    @property({ displayName: 'Default Skin', tooltip: 'Default skin name' })
    protected _defaultSkin = '';

    @property({ displayName: 'Default Skin', tooltip: 'Default skin name' })
    public get defaultSkin(): string {
        return this._defaultSkin;
    }
    public set defaultSkin(val: string) {
        if (this._defaultSkin !== val) {
            this._defaultSkin = val;
            this.setSkin(val);
        }
    }

    public get skin(): string {
        return this._data && this._data.currentSkinName ? this._data.currentSkinName : this._defaultSkin;
    }
    public set skin(val: string) {
        this.setSkin(val);
    }

    @property({ tooltip: 'Default animation name' })
    public defaultAnimation = '';

    @property({ tooltip: 'Loop current animation' })
    public loop = true;

    @property({ tooltip: 'Playback speed multiplier' })
    public timeScale = 1.0;

    @property({ tooltip: 'Pause playback' })
    public paused = false;

    @property({ tooltip: 'Interpolate smoothly between baked frames' })
    public interpolateFrames = true;

    @property({ tooltip: 'Enable global multi-drawcall dynamic batching' })
    public enableBatch = true;

    @property({ tooltip: 'Default crossfade mix duration (seconds) between animations' })
    public defaultMix = 0;

    @property({
        displayName: 'Premultiplied Alpha',
        tooltip: 'Enable premultiplied alpha (SrcBlend = ONE, DstBlend = ONE_MINUS_SRC_ALPHA) if spine texture was exported with premultiplied alpha',
    })
    protected _premultipliedAlpha = true;

    @property({
        displayName: 'Premultiplied Alpha',
        tooltip: 'Enable premultiplied alpha (SrcBlend = ONE, DstBlend = ONE_MINUS_SRC_ALPHA) if spine texture was exported with premultiplied alpha',
    })
    public get premultipliedAlpha(): boolean {
        return this._premultipliedAlpha;
    }
    public set premultipliedAlpha(val: boolean) {
        if (this._premultipliedAlpha !== val) {
            this._premultipliedAlpha = val;
            this._updateBlendFactors();
            this.markForUpdateRenderData();
        }
    }

    onFocusInEditor(): void {
        if (!this._data || !this._data.isValid) {
            CCClass.Attr.setClassAttr(this, 'defaultAnimation', 'type', "CCString");
            CCClass.Attr.setClassAttr(this, 'defaultSkin', 'type', "CCString");
            return;
        }

        const skins = this._data.getSkinNames();
        if (skins && skins.length > 0) {
            const skinList = CC_IEnumList.generator(skins);
            CCClass.Attr.setClassAttr(this, 'defaultSkin', 'type', "Enum");
            CCClass.Attr.setClassAttr(this, 'defaultSkin', 'enumList', skinList);
        } else {
            CCClass.Attr.setClassAttr(this, 'defaultSkin', 'type', "CCString");
        }

        const _data = this._data.getAnimationNames();
        const _list = CC_IEnumList.generator(_data);
        CCClass.Attr.setClassAttr(this, 'defaultAnimation', 'type', "Enum");
        CCClass.Attr.setClassAttr(this, 'defaultAnimation', 'enumList', _list);

        if (EDITOR && this.defaultAnimation && (!this._currentTrack || this._currentTrack.animationName !== this.defaultAnimation)) {
            if (this._data.findAnimation(this.defaultAnimation)) {
                this.setAnimation(0, this.defaultAnimation, this.loop);
            }
        }
    }

    private static _sharedPmaMaterial: Material | null = null;

    /**
     * Get or create a globally shared material configured for premultiplied alpha (ONE, ONE_MINUS_SRC_ALPHA).
     * Sharing a single Material asset across all FastSpine instances is essential for Cocos Creator's
     * Batcher2D to batch multiple instances into the same draw call instead of breaking batch per node.
     */
    public static getSharedPmaMaterial(baseMat: Material): Material {
        if (!FastSpine._sharedPmaMaterial || !FastSpine._sharedPmaMaterial.isValid) {
            const pmaMat = new Material();
            pmaMat.copy(baseMat, {
                states: {
                    blendState: {
                        targets: [{
                            blend: true,
                            blendSrc: BlendFactor.ONE,
                            blendDst: BlendFactor.ONE_MINUS_SRC_ALPHA,
                            blendSrcAlpha: BlendFactor.ONE,
                            blendDstAlpha: BlendFactor.ONE_MINUS_SRC_ALPHA,
                        }],
                    },
                },
            });
            FastSpine._sharedPmaMaterial = pmaMat;
        }
        return FastSpine._sharedPmaMaterial;
    }

    protected _updateBuiltinMaterial(): Material {
        const baseMat = super._updateBuiltinMaterial();
        if (this._customMaterial) {
            return this._customMaterial;
        }
        if (this._premultipliedAlpha) {
            return FastSpine.getSharedPmaMaterial(baseMat);
        }
        return baseMat;
    }

    /**
     * Override UIRenderer._updateBlendFunc.
     * Default UIRenderer._updateBlendFunc calls this.getMaterialInstance(0) whenever
     * blendSrc !== default, which clones a unique MaterialInstance per node and causes
     * Batcher2D to break batches on every character.
     * By providing a shared Material with pre-configured blend states in _updateBuiltinMaterial,
     * we avoid per-node material instantiation and preserve dynamic batching.
     */
    public _updateBlendFunc(): void {
        // No-op to prevent per-node MaterialInstance cloning and maintain batching
    }

    public _updateBlendFactors(): void {
        this._srcBlendFactor = this._premultipliedAlpha ? BlendFactor.ONE : BlendFactor.SRC_ALPHA;
        this._dstBlendFactor = BlendFactor.ONE_MINUS_SRC_ALPHA;
        if (this._materialInstances && this._materialInstances[0]) {
            this._materialInstances[0].destroy();
            this._materialInstances[0] = null;
        }
        (this as any).updateMaterial?.();
    }

    // Runtime data
    private _data: FastSpineData = new FastSpineData();
    public get data(): FastSpineData {
        return this._data;
    }
    public _curDrawOrderId = -1;

    private _currentTrack: TrackEntry | null = null;
    private _tracks: Map<number, TrackEntry> = new Map();
    private _eventTarget: EventTarget = new EventTarget();

    private _completeListener: ((entry: TrackEntry) => void) | null = null;
    private _eventListener: ((entry: TrackEntry, event: FastSpineEvent) => void) | null = null;

    // Mixing table: key = `${fromAnim}->${toAnim}`, value = duration
    private _mixTable: Map<string, number> = new Map();

    public setMix(fromAnimation: string, toAnimation: string, duration: number): void {
        if (!fromAnimation || !toAnimation) return;
        this._mixTable.set(`${fromAnimation}->${toAnimation}`, Math.max(0, duration));
    }

    public getMix(fromAnimation: string, toAnimation: string): number {
        if (!fromAnimation || !toAnimation) return this.defaultMix;
        const key = `${fromAnimation}->${toAnimation}`;
        if (this._mixTable.has(key)) {
            return this._mixTable.get(key)!;
        }
        return this.defaultMix;
    }

    public get animation(): string {
        return this._currentTrack ? this._currentTrack.animationName : this.defaultAnimation;
    }
    public set animation(val: string) {
        this.setAnimation(0, val, this.loop);
    }

    public get currentTime(): number {
        return this._currentTrack ? this._currentTrack.trackTime : 0;
    }
    public set currentTime(val: number) {
        if (this._currentTrack) {
            this._currentTrack.trackTime = val;
            this.markForUpdateRenderData();
        }
    }

    public __preload(): void {
        super.__preload();
        this._updateBlendFactors();
        this._flushAssembler();
    }

    public onLoad(): void {
        super.onLoad();
        this._updateBlendFactors();
        this._flushAssembler();
        this._initData();
    }

    public onEnable(): void {
        super.onEnable();
        FastSpineBatchManager.instance.register(this);
        if (!this._data || !this._data.isValid) {
            this._initData();
        }
        if (this.defaultAnimation && (!this._currentTrack || !this._currentTrack.animation)) {
            this.setAnimation(0, this.defaultAnimation, this.loop);
        }
        this.markForUpdateRenderData();
        if (typeof (this as any).updateRenderer === 'function') {
            (this as any).updateRenderer();
        }
    }

    public onDisable(): void {
        super.onDisable();
        FastSpineBatchManager.instance.unregister(this);
    }

    protected _flushAssembler(): void {
        if (this._assembler !== fastSpineAssembler) {
            this._assembler = fastSpineAssembler;
        }
        if (!this._renderData) {
            this._renderData = fastSpineAssembler.createData(this);
        }
        (this as any).updateMaterial?.();
    }

    protected _render(render: any): void {
        if (!this._assembler) {
            this._flushAssembler();
        }
        if (this._renderData && this._texture) {
            render.commitComp(this, this._renderData, this._texture, this._assembler, null);
        }
    }

    protected _canRender(): boolean {
        if (!super._canRender()) {
            return false;
        }
        return !!this._texture && !!this._data && this._data.isValid;
    }

    private _getBuffer(): ArrayBuffer | null {
        if (!this._fastSpineData) return null;
        const asset = this._fastSpineData as any;
        if (typeof asset.buffer === 'function') {
            try {
                const b = asset.buffer();
                if (b && b.byteLength > 0) return b;
            } catch (e) {}
        }
        if (asset._buffer && asset._buffer.byteLength > 0) {
            return asset._buffer;
        }
        if (asset._nativeAsset && asset._nativeAsset.byteLength > 0) {
            return asset._nativeAsset;
        }
        if (asset._nativeAsset && asset._nativeAsset.buffer && asset._nativeAsset.buffer.byteLength > 0) {
            return asset._nativeAsset.buffer;
        }
        // In Editor mode, read directly from library/ or project filesystem
        if (EDITOR && typeof window !== 'undefined') {
            try {
                const req = (window as any).require || (globalThis as any).require;
                if (typeof req === 'function') {
                    const fs = req('fs');
                    const path = req('path');
                    const ed = (window as any).Editor || (globalThis as any).Editor;
                    const projPath = (ed && ed.Project && ed.Project.path)
                        ? ed.Project.path
                        : (typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : '');
                    const uuid = asset._uuid || asset.uuid;
                    if (uuid && projPath) {
                        const prefix = uuid.substring(0, 2);
                        const libPath = path.join(projPath, 'library', prefix, `${uuid}.bin`);
                        if (fs.existsSync(libPath)) {
                            const fileBuf = fs.readFileSync(libPath);
                            return fileBuf.buffer.slice(fileBuf.byteOffset, fileBuf.byteOffset + fileBuf.byteLength);
                        }
                    }
                }
            } catch (e) {}
        }
        return null;
    }

    private _updateContentSize(): void {
        if (!this._data || !this._data.isValid || this._data.vertexCountPerFrame === 0) return;
        const uiTrans = this.getComponent(UITransform);
        if (!uiTrans) return;

        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        const pos = this._data.allPositions;
        const cols = this._data.allColors;
        const startFrame = this._data.currentSkin ? this._data.currentSkin.startFrame : 0;
        const vc = this._data.vertexCountPerFrame;
        const base = startFrame * vc;

        for (let i = 0; i < vc; i++) {
            if (cols && cols.length > base + i && (cols[base + i] >>> 24) === 0) continue;
            const x = pos[(base + i) * 2];
            const y = pos[(base + i) * 2 + 1];
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
        if (maxX > minX && maxY > minY) {
            const w = Math.ceil(maxX - minX);
            const h = Math.ceil(maxY - minY);
            uiTrans.setContentSize(w, h);
            if (w > 0) uiTrans.anchorX = -minX / w;
            if (h > 0) uiTrans.anchorY = -minY / h;
        }
    }

    private _initData(): void {
        const buffer = this._getBuffer();
        if (buffer) {
            if (this._data.parse(buffer)) {
                const skins = this._data.getSkinNames();
                if (this._defaultSkin && skins.includes(this._defaultSkin)) {
                    this.setSkin(this._defaultSkin);
                } else if (skins.length > 0) {
                    this.setSkin(skins[0]);
                }
                this._updateContentSize();
                if (this.defaultAnimation) {
                    this.setAnimation(0, this.defaultAnimation, this.loop);
                } else {
                    const anims = this._data.getAnimationNames();
                    if (anims.length > 0) {
                        this.setAnimation(0, anims[0], this.loop);
                    }
                }
                this.onFocusInEditor();
            }
        } else if (this._fastSpineData) {
            const asset = this._fastSpineData as any;
            const uuid = asset._uuid || asset.uuid;
            if (uuid && typeof assetManager !== 'undefined') {
                assetManager.loadAny({ uuid }, (err: Error, loadedAsset: Asset) => {
                    if (!err && loadedAsset) {
                        this._initData();
                    }
                });
            }
        }
        (this as any).updateMaterial?.();
        this.markForUpdateRenderData();
        if (typeof (this as any).updateRenderer === 'function') {
            (this as any).updateRenderer();
        }
    }

    public update(dt: number): void {
        if (!this._data || !this._data.isValid) return;

        if (EDITOR && this.defaultAnimation && (!this._currentTrack || this._currentTrack.animationName !== this.defaultAnimation)) {
            if (this._data.findAnimation(this.defaultAnimation)) {
                this.setAnimation(0, this.defaultAnimation, this.loop);
            }
        }

        if (this.paused) return;

        const effectiveDt = dt * this.timeScale;
        if (effectiveDt === 0) return;

        for (const [trackIndex, entry] of this._tracks) {
            if (!entry || !entry.animation) continue;

            const oldTime = entry.trackTime;
            entry.trackTime += effectiveDt;

            // Advance mixing from entry
            if (entry.mixingFrom) {
                const from = entry.mixingFrom;
                from.trackTime += effectiveDt;
                entry.mixTime += effectiveDt;
                if (entry.mixTime >= entry.mixDuration) {
                    this._emitEvent(FastSpineEventType.END, from);
                    entry.mixingFrom = null;
                }
            }

            const anim = entry.animation;
            const dur = anim.duration > 0 ? anim.duration : 1 / this._data.fps;
            // Check completion
            if (!entry.loop && entry.trackTime >= dur && !entry.isComplete) {
                entry.isComplete = true;
                this._emitEvent(FastSpineEventType.COMPLETE, entry);
                if (this._completeListener) this._completeListener(entry);
            }

            // Check timeline events
            this._checkEvents(entry, oldTime, entry.trackTime);

            // Check queue advance
            if (entry.next && entry.trackTime >= entry.next.delay) {
                const nextEntry = entry.next;
                entry.next = null;
                if (nextEntry.mixDuration > 0) {
                    nextEntry.mixingFrom = entry;
                    entry.mixingTo = nextEntry;
                    nextEntry.mixTime = 0;
                    this._emitEvent(FastSpineEventType.INTERRUPT, entry);
                } else {
                    this._emitEvent(FastSpineEventType.END, entry);
                }
                this._tracks.set(trackIndex, nextEntry);
                if (trackIndex === 0) this._currentTrack = nextEntry;
                this._emitEvent(FastSpineEventType.START, nextEntry);
            }
        }

        this.markForUpdateRenderData();
    }

    private _checkEvents(entry: TrackEntry, oldTime: number, newTime: number): void {
        const anim = entry.animation;
        if (!anim || !this._data || !this._data.events || this._data.events.length === 0) return;
        const dur = anim.duration > 0 ? anim.duration : 1 / this._data.fps;
        const t1 = entryLoopTime(oldTime, dur, entry.loop);
        const t2 = entryLoopTime(newTime, dur, entry.loop);

        for (const ev of this._data.events) {
            if (ev.frame >= anim.startFrame && ev.frame < anim.startFrame + anim.frameCount) {
                const inRange = t2 >= t1
                    ? (ev.time >= t1 && ev.time <= t2)
                    : (ev.time >= t1 || ev.time <= t2);
                if (inRange) {
                    this._emitEvent(FastSpineEventType.EVENT, entry, ev);
                    if (this._eventListener) {
                        this._eventListener(entry, ev);
                    }
                }
            }
        }
    }

    /**
     * Drop-in sp.Skeleton API: Set animation on track
     */
    public setAnimation(trackIndex: number, animName: string, loop = true, crossfade?: number): TrackEntry | null {
        const anim = this._data.findAnimation(animName);
        if (!anim) return null;

        const curEntry = this._tracks.get(trackIndex);
        let mixDuration = 0;

        if (curEntry && curEntry.animation) {
            const prevAnimName = curEntry.animationName;
            if (typeof crossfade === 'number' && crossfade >= 0) {
                mixDuration = crossfade;
                this.setMix(prevAnimName, animName, crossfade);
            } else {
                mixDuration = this.getMix(prevAnimName, animName);
            }
        }

        const entry: TrackEntry = {
            trackIndex,
            animation: anim,
            animationName: animName,
            loop,
            delay: 0,
            trackTime: 0,
            isComplete: false,
            mixDuration,
            mixTime: 0,
            mixingFrom: (curEntry && mixDuration > 0) ? curEntry : null,
            mixingTo: null,
            next: null,
            alpha: 1,
        };

        if (curEntry) {
            if (curEntry.mixingFrom) {
                this._emitEvent(FastSpineEventType.END, curEntry.mixingFrom);
                curEntry.mixingFrom = null;
            }
            if (mixDuration > 0) {
                curEntry.mixingTo = entry;
                this._emitEvent(FastSpineEventType.INTERRUPT, curEntry);
            } else {
                this._emitEvent(FastSpineEventType.END, curEntry);
            }
        }

        this._tracks.set(trackIndex, entry);
        if (trackIndex === 0) {
            this._currentTrack = entry;
        }

        this._emitEvent(FastSpineEventType.START, entry);
        this.markForUpdateRenderData();
        return entry;
    }

    /**
     * Drop-in sp.Skeleton API: Add animation to queue
     * Supports both (trackIndex, animName, loop, crossfade) and (trackIndex, animName, loop, delay, crossfade)
     */
    public addAnimation(
        trackIndex: number,
        animName: string,
        loop = true,
        delayOrCrossfade = 0,
        crossfade?: number
    ): TrackEntry | null {
        let delay = 0;
        let actualCrossfade: number | undefined = undefined;

        if (crossfade !== undefined) {
            delay = delayOrCrossfade;
            actualCrossfade = crossfade;
        } else if (delayOrCrossfade > 0) {
            actualCrossfade = delayOrCrossfade;
            delay = 0;
        }

        const curEntry = this._tracks.get(trackIndex);
        if (!curEntry || !curEntry.animation) {
            return this.setAnimation(trackIndex, animName, loop, actualCrossfade);
        }

        let lastEntry = curEntry;
        while (lastEntry.next) {
            lastEntry = lastEntry.next;
        }

        const anim = this._data.findAnimation(animName);
        if (!anim) return null;

        let mixDuration = 0;
        if (typeof actualCrossfade === 'number' && actualCrossfade >= 0) {
            mixDuration = actualCrossfade;
            this.setMix(lastEntry.animationName, animName, actualCrossfade);
        } else {
            mixDuration = this.getMix(lastEntry.animationName, animName);
        }

        let effectiveDelay = delay;
        if (effectiveDelay <= 0) {
            const prevDur = lastEntry.animation ? (lastEntry.animation.duration > 0 ? lastEntry.animation.duration : 1 / this._data.fps) : 0;
            effectiveDelay = Math.max(0, prevDur - mixDuration);
        }

        const newEntry: TrackEntry = {
            trackIndex,
            animation: anim,
            animationName: animName,
            loop,
            delay: effectiveDelay,
            trackTime: 0,
            isComplete: false,
            mixDuration,
            mixTime: 0,
            mixingFrom: null,
            mixingTo: null,
            next: null,
            alpha: 1,
        };

        lastEntry.next = newEntry;
        return newEntry;
    }

    public clearTrack(trackIndex: number): void {
        const entry = this._tracks.get(trackIndex);
        if (entry) {
            if (entry.mixingFrom) {
                this._emitEvent(FastSpineEventType.END, entry.mixingFrom);
                entry.mixingFrom = null;
            }
            this._emitEvent(FastSpineEventType.END, entry);
            this._tracks.delete(trackIndex);
        }
        if (trackIndex === 0) this._currentTrack = null;
    }

    public clearTracks(): void {
        for (const [trackIndex] of this._tracks) {
            this.clearTrack(trackIndex);
        }
        this._tracks.clear();
        this._currentTrack = null;
    }

    public getCurrent(trackIndex = 0): TrackEntry | null {
        return this._tracks.get(trackIndex) || null;
    }

    public findAnimation(name: string): FastSpineAnimation | null {
        return this._data.findAnimation(name);
    }

    public getAnimationNames(): string[] {
        return this._data.getAnimationNames();
    }

    /**
     * Drop-in sp.Skeleton API: Set active skin
     */
    public setSkin(skinName: string): boolean {
        this._defaultSkin = skinName;
        if (!this._data || !this._data.isValid) {
            return false;
        }

        const ok = this._data.setSkin(skinName);
        if (!ok) {
            return false;
        }

        // Rebind track animations to the newly selected skin
        for (const [, entry] of this._tracks) {
            if (entry && entry.animationName) {
                const newAnim = this._data.findAnimation(entry.animationName, skinName);
                if (newAnim) {
                    entry.animation = newAnim;
                }
            }
        }
        if (this._currentTrack && this._currentTrack.animationName) {
            const newAnim = this._data.findAnimation(this._currentTrack.animationName, skinName);
            if (newAnim) {
                this._currentTrack.animation = newAnim;
            }
        }

        this._updateContentSize();
        this.markForUpdateRenderData();
        return true;
    }

    public getSkinNames(): string[] {
        return this._data ? this._data.getSkinNames() : [];
    }

    public setCompleteListener(listener: (entry: TrackEntry) => void): void {
        this._completeListener = listener;
    }

    public setEventListener(listener: (entry: TrackEntry, event: FastSpineEvent) => void): void {
        this._eventListener = listener;
    }

    public on(type: string, callback: Function, target?: any): void {
        this._eventTarget.on(type, callback as any, target);
    }

    public off(type: string, callback: Function, target?: any): void {
        this._eventTarget.off(type, callback as any, target);
    }

    private _emitEvent(type: string, ...args: any[]): void {
        this._eventTarget.emit(type, ...args);
    }

    /**
     * Query playback progress for assembler
     */
    public getPlaybackProgress(): FastSpinePlaybackProgress {
        const dummy: FastSpinePlaybackProgress = {
            frame1: 0,
            frame2: 0,
            alpha: 0,
            isComplete: true,
            isMixing: false,
            mixAlpha: 1,
            fromFrame1: 0,
            fromFrame2: 0,
            fromAlpha: 0,
            fromOrderId: 0,
            toOrderId: 0,
        };

        if (!this._currentTrack || !this._currentTrack.animation || !this._data || !this._data.isValid) {
            return dummy;
        }

        const skinName = this._data.currentSkinName;
        const curEntry = this._currentTrack;
        const toProg = this._data.getFrameProgress(
            curEntry.animationName,
            curEntry.trackTime,
            curEntry.loop,
            skinName
        );

        const toFrame = (this.interpolateFrames && toProg.alpha >= 0.5) ? toProg.frame2 : toProg.frame1;
        const toOrderId = this._data.getDrawOrderId(toFrame);

        if (curEntry.mixingFrom && curEntry.mixingFrom.animation && curEntry.mixDuration > 0) {
            const fromEntry = curEntry.mixingFrom;
            const fromProg = this._data.getFrameProgress(
                fromEntry.animationName,
                fromEntry.trackTime,
                fromEntry.loop,
                skinName
            );

            const fromFrame = (this.interpolateFrames && fromProg.alpha >= 0.5) ? fromProg.frame2 : fromProg.frame1;
            const fromOrderId = this._data.getDrawOrderId(fromFrame);

            const mixAlpha = Math.min(1, Math.max(0, curEntry.mixTime / curEntry.mixDuration));

            return {
                frame1: toProg.frame1,
                frame2: toProg.frame2,
                alpha: toProg.alpha,
                isComplete: toProg.isComplete,
                isMixing: mixAlpha < 1.0,
                mixAlpha,
                fromFrame1: fromProg.frame1,
                fromFrame2: fromProg.frame2,
                fromAlpha: fromProg.alpha,
                fromOrderId,
                toOrderId,
            };
        }

        return {
            frame1: toProg.frame1,
            frame2: toProg.frame2,
            alpha: toProg.alpha,
            isComplete: toProg.isComplete,
            isMixing: false,
            mixAlpha: 1,
            fromFrame1: toProg.frame1,
            fromFrame2: toProg.frame2,
            fromAlpha: toProg.alpha,
            fromOrderId: toOrderId,
            toOrderId: toOrderId,
        };
    }
}

function entryLoopTime(time: number, duration: number, loop: boolean): number {
    if (duration <= 0) return 0;
    if (loop) {
        let t = time % duration;
        if (t < 0) t += duration;
        return t;
    }
    return Math.min(time, duration);
}
