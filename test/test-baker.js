'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { SpineParser } = require('../lib/spine-parser');
const { SpineBaker, resolveSpineWasmDir } = require('../lib/spine-baker');
const { FastSpineBinary } = require('../lib/fastspine-binary');
const { AssetExporter } = require('../lib/asset-exporter');

function inspectFrameBounds(decoded, frameIdx = 0) {
    const f = decoded.frames[frameIdx];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let nanCount = 0, activeVerts = 0, nonZeroUV = 0;
    for (let i = 0; i < decoded.vertexCountPerFrame; i++) {
        const x = f.positions[i * 2];
        const y = f.positions[i * 2 + 1];
        const u = f.uvs[i * 2];
        const v = f.uvs[i * 2 + 1];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(u) || !Number.isFinite(v)) {
            nanCount++;
            continue;
        }
        if ((f.colors[i] >>> 24) > 0) {
            activeVerts++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (u !== 0 || v !== 0) nonZeroUV++;
        }
    }
    return {
        minX, maxX, minY, maxY,
        width: maxX - minX,
        height: maxY - minY,
        nanCount,
        activeVerts,
        nonZeroUV,
    };
}

async function runTest() {
    console.log('=== Test FastSpine Baker Engine (Spine 3.8 + 4.2) ===\n');

    // 1. Scan project spines
    const assetsDir = path.resolve(__dirname, '../../../assets');
    const found = AssetExporter.scanProjectSpines(assetsDir);
    console.log(`Found ${found.length} Spine skeleton(s) in ${assetsDir}:`);
    for (const f of found) {
        console.log(` - ${f.name} (v${f.spineVersion}, family=${f.runtimeFamily}, hasAtlas=${f.hasAtlas}, anims=${f.animationsCount}, skins=${f.skinsCount})`);
    }

    const daughterJson = path.resolve(__dirname, '../../../assets/game/spines/daughter.json');
    assert.ok(fs.existsSync(daughterJson), `Target spine not found: ${daughterJson}`);

    // 2. Verify Spine 4.x Atlas & Version parsing
    const { skeleton, atlas, atlasPath } = SpineParser.loadFromFile(daughterJson);
    const ver = SpineParser.detectVersion(skeleton, atlas);
    assert.strictEqual(ver.runtimeFamily, '4.2', `Expected runtimeFamily 4.2, got ${ver.runtimeFamily}`);
    assert.strictEqual(ver.isV4, true);
    assert.ok(atlas && atlas.pages.length === 1, 'Expected 1 atlas page');
    assert.strictEqual(atlas.pages[0].pma, true, 'Expected atlas pma=true from daughter.atlas.txt');
    const bodyRegion = atlas.findRegion('body');
    assert.ok(bodyRegion && bodyRegion.width === 361 && bodyRegion.height === 487 && bodyRegion.degrees === 90, 'Expected Spine 4.x bounds & rotate:90 parsed for body');
    assert.ok(bodyRegion.u2 > bodyRegion.u && bodyRegion.v2 > bodyRegion.v, 'Expected valid non-zero UV span for body');
    console.log('[PASS] Spine 4.x atlas & version parsing');

    // 3. Test Spine 4.2 WASM bake on daughter.json
    const wasm42Dir = resolveSpineWasmDir('4.2');
    assert.ok(wasm42Dir, 'Spine 4.2 WASM directory not resolved');
    console.log(`Resolved Spine 4.2 WASM dir: ${wasm42Dir}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pts-spine-test-'));
    try {
        const result = await AssetExporter.bakeSpineAsset(daughterJson, {
            outputDir: tmpDir,
            fps: 30,
            createPrefab: true,
        });
        console.log(`4.2 WASM bake OK: engine=${result.metadata.engine}, frames=${result.metadata.totalFrames}, vc=${result.metadata.vertexCountPerFrame}, ic=${result.metadata.indexCount}, size=${result.metadata.binarySize} bytes`);
        assert.strictEqual(result.metadata.engine, 'SpineWasm 4.2');
        assert.strictEqual(result.metadata.animations.length, 82);

        const decoded = FastSpineBinary.decode(fs.readFileSync(result.binPath));
        assert.strictEqual(decoded.frames.length, result.metadata.totalFrames);

        const b0 = inspectFrameBounds(decoded, 0);
        console.log('Frame 0 (Lose) bounds:', b0);
        assert.strictEqual(b0.nanCount, 0);
        assert.ok(b0.width > 400 && b0.width < 1200, `Unexpected width: ${b0.width}`);
        assert.ok(b0.height > 1400 && b0.height < 2400, `Unexpected height: ${b0.height}`);
        assert.strictEqual(b0.nonZeroUV, b0.activeVerts, 'Every active vertex must have valid non-zero UVs');

        // Verify ADang/2 (used in game.scene) too
        const adang2 = decoded.animations.find(a => a.name === 'ADang/2');
        assert.ok(adang2, 'Expected ADang/2 animation');
        const bAdang = inspectFrameBounds(decoded, adang2.startFrame);
        console.log('ADang/2 frame 0 bounds:', bAdang);
        assert.strictEqual(bAdang.nanCount, 0);
        assert.strictEqual(bAdang.nonZeroUV, bAdang.activeVerts);

        // Verify generated prefab PMA and anchor/size
        const prefab = JSON.parse(fs.readFileSync(result.prefabPath, 'utf8'));
        const uiTrans = prefab.find(o => o.__type__ === 'cc.UITransform');
        const comp = prefab.find(o => o.__type__ === 'aa451f3U6pCh5/UMfb5syfK');
        assert.strictEqual(comp._premultipliedAlpha, true);
        assert.ok(uiTrans._contentSize.width < 1000 && uiTrans._contentSize.height < 2500);
        console.log('[PASS] Spine 4.2 WASM bake + binary round-trip + prefab verification');

        // 4. Test PureJS 4.x fallback on daughter.json (subset check)
        const jsBaker = new SpineBaker(skeleton, atlas, {
            fps: 10,
            spineJsonPath: daughterJson,
            atlasPath,
            forceJs: true,
        });
        const jsRes = await jsBaker.bake();
        assert.strictEqual(jsRes.metadata.engine, 'PureJS (4.x)');
        const jsDec = FastSpineBinary.decode(jsRes.buffer);
        const jsB0 = inspectFrameBounds(jsDec, 0);
        console.log('PureJS 4.x Frame 0 bounds:', jsB0);
        assert.strictEqual(jsB0.nanCount, 0);
        assert.ok(jsB0.width > 300 && jsB0.width < 2500, `PureJS width exploded: ${jsB0.width}`);
        assert.ok(jsB0.height > 1000 && jsB0.height < 3500, `PureJS height exploded: ${jsB0.height}`);
        assert.strictEqual(jsB0.nonZeroUV, jsB0.activeVerts);
        console.log('[PASS] Spine 4.x PureJS fallback verification');

        // 5. Test Spine 3.8 WASM backward compatibility with synthetic 3.8 skeleton
        const wasm38Dir = resolveSpineWasmDir('3.8');
        if (wasm38Dir) {
            const skel38Path = path.join(tmpDir, 'test38.json');
            const atlas38Path = path.join(tmpDir, 'test38.atlas');
            const skel38 = {
                skeleton: { hash: 'abc', spine: '3.8.99', x: -50, y: -50, width: 100, height: 100 },
                bones: [{ name: 'root' }],
                slots: [{ name: 'box', bone: 'root', attachment: 'box' }],
                skins: [{ name: 'default', attachments: { box: { box: { x: 0, y: 0, width: 100, height: 100 } } } }],
                animations: {
                    idle: {
                        bones: {
                            root: {
                                rotate: [{ time: 0, angle: 0 }, { time: 0.5, angle: 90 }],
                            },
                        },
                    },
                },
            };
            const atlas38 = [
                'test38.png',
                'size: 128,128',
                'format: RGBA8888',
                'filter: Linear,Linear',
                'repeat: none',
                'box',
                '  rotate: false',
                '  xy: 2, 2',
                '  size: 100, 100',
                '  orig: 100, 100',
                '  offset: 0, 0',
                '  index: -1',
                '',
            ].join('\n');
            fs.writeFileSync(skel38Path, JSON.stringify(skel38), 'utf8');
            fs.writeFileSync(atlas38Path, atlas38, 'utf8');

            const res38 = await AssetExporter.bakeSpineAsset(skel38Path, {
                outputDir: tmpDir,
                fps: 30,
                createPrefab: false,
            });
            assert.strictEqual(res38.metadata.engine, 'SpineWasm 3.8');
            const dec38 = FastSpineBinary.decode(fs.readFileSync(res38.binPath));
            const b38 = inspectFrameBounds(dec38, 0);
            console.log('Spine 3.8 WASM Frame 0 bounds:', b38);
            assert.strictEqual(b38.nanCount, 0);
            assert.ok(Math.abs(b38.width - 100) < 1 && Math.abs(b38.height - 100) < 1);
            console.log('[PASS] Spine 3.8 WASM backward compatibility verification');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    console.log('\n[PASS] All Spine 3.8 & 4.2 Baker and Binary tests passed!\n');
}

runTest().catch(err => {
    console.error('[FAIL]', err);
    process.exit(1);
});
