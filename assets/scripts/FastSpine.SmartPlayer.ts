import { _decorator, CCInteger } from "cc";
import { Smart_StartUp } from "db://pts-core/scripts/Components/Smart/Smart.StartUp";
import { FastSpine, FastSpineEventType } from "./FastSpine";
import { CC_IEnumList } from "db://pts-core/scripts/interfaces/cc/CC.IEnumable";
import { Helper_Skeleton } from "db://pts-core/scripts/helper/Common/Helper.Skeleton";
import { pConst } from "db://pts-core/scripts/utils";

const { ccclass, property } = _decorator

@ccclass("FastSpine_SmartPlayer")
export class FastSpine_SmartPlayer extends Smart_StartUp {
    @property({ type: FastSpine, group: pConst.GROUPS.CORE })
    target: FastSpine = null;

    @property({ type: CCInteger, group: pConst.GROUPS.CORE })
    track: number = 0;

    @property({ group: pConst.GROUPS.CORE, type: Helper_Skeleton })
    helper: Helper_Skeleton[] = []

    onFocusInEditor(): void {
        if(!this.target) return;
        const _anims = this.target.getAnimationNames();
        const _list = CC_IEnumList.generator(_anims);

        this.helper.forEach(_helper => _helper.focus(_list));
    }

    protected _chain(i?: number) {
        let _i = typeof i === 'number' ? i : 0;
        const _cur = this.helper[_i];
        if(!_cur) return;
        const _is = _i === this.helper.length - 1;
        const _loop = _is ? _cur.loop : false;
        this.target.setAnimation(this.track, _cur.anim, _loop);

        this.target.setEventListener((_entry, _event) => {
            if(_event.name === FastSpineEventType.COMPLETE) {
                this._chain(_i + 1);
            }
        })
    }

    protected _onExecute() {
        let _last = "";
        for(let i = 0; i < this.helper.length; i++) {
            const _cur = this.helper[i];
            const _prev = this.helper[i - 1];
            _last = !!_prev ? _prev.anim : this.target.animation;
            this.target.setMix(_last, _cur.anim, _cur.mixin);
        }
        return this._chain();
    }

    protected _onPause(): void {
    }

    protected _onResume(): void {
    }

    protected _onStop(): void {
    }
}
