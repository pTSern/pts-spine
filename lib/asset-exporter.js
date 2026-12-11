'use strict';

const fs = require('fs');
const path = require('path');
const { SpineParser } = require('./spine-parser');
const { SpineBaker } = require('./spine-baker');

class AssetExporter {
    static resolveProjectRoot(targetPath) {
        if (typeof Editor !== 'undefined' && Editor.Project && Editor.Project.path) {
            return Editor.Project.path;
        }
        let dir = targetPath ? path.dirname(path.resolve(targetPath)) : process.cwd();
        for (let i = 0; i < 12; i++) {
            if (fs.existsSync(path.join(dir, 'assets')) && fs.existsSync(path.join(dir, 'library'))) {
                return dir;
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
        return process.cwd();
    }

    /**
     * Bake a single Spine asset from file path
     * @param {string} spineJsonPath
     * @param {Object} options
     * @param {string} [options.outputDir] - defaults to same directory as spineJsonPath
     * @param {number} [options.fps=30]
     * @param {string} [options.skin='default']
     * @param {boolean} [options.createPrefab=true]
     * @param {boolean} [options.createJson=false]
     * @param {boolean} [options.interpolateFrames=true]
     * @returns {Promise<{ binPath: string, jsonPath: string|null, prefabPath: string|null, metadata: Object }>}
     */
    static async bakeSpineAsset(spineJsonPath, options = {}) {
        if (!fs.existsSync(spineJsonPath)) {
            throw new Error(`Spine asset file not found: ${spineJsonPath}`);
        }

        const { skeleton, atlas, atlasPath } = SpineParser.loadFromFile(spineJsonPath);
        const fps = options.fps || 30;

        const baker = new SpineBaker(skeleton, atlas, {
            fps,
            skin: options.skin,
            skins: options.skins,
            spineJsonPath,
            atlasPath,
        });
        const result = await baker.bake();

        const baseDir = options.outputDir || path.dirname(spineJsonPath);
        if (!fs.existsSync(baseDir)) {
            fs.mkdirSync(baseDir, { recursive: true });
        }

        const baseName = path.basename(spineJsonPath, path.extname(spineJsonPath));
        const binFileName = `${baseName}.fastspine.bin`;
        const binPath = path.join(baseDir, binFileName);

        // 1. Write binary
        fs.writeFileSync(binPath, result.buffer);

        // 2. Optional metadata JSON generation
        let jsonPath = null;
        if (options.createJson === true) {
            const jsonFileName = `${baseName}.fastspine.json`;
            jsonPath = path.join(baseDir, jsonFileName);
            fs.writeFileSync(jsonPath, JSON.stringify(result.metadata, null, 2), 'utf8');
        }

        // Immediately sync to editor library/ folder if meta already exists
        const projectRoot = this.resolveProjectRoot(binPath);
        if (fs.existsSync(binPath + '.meta')) {
            try {
                const bm = JSON.parse(fs.readFileSync(binPath + '.meta', 'utf8'));
                if (bm.uuid) {
                    const prefix = bm.uuid.substring(0, 2);
                    const libTarget = path.join(projectRoot, 'library', prefix, `${bm.uuid}.bin`);
                    if (fs.existsSync(path.dirname(libTarget))) {
                        fs.writeFileSync(libTarget, result.buffer);
                    }
                }
            } catch (e) {}
        }

        // Refresh AssetDB before prefab generation if .bin.meta does not exist yet so prefab gets binUuid on first bake
        if (options.createPrefab !== false && !fs.existsSync(binPath + '.meta')) {
            await this.refreshAssetDb(baseDir);
        }

        // Optional prefab generation
        let prefabPath = null;
        if (options.createPrefab !== false) {
            prefabPath = path.join(baseDir, `${baseName}_fastspine.prefab`);

            // Try resolving texture UUID from atlas
            let texUuid = null;
            if (atlas && atlas.pages && atlas.pages.length > 0) {
                const pageName = atlas.pages[0].name;
                const srcDir = path.dirname(spineJsonPath);
                const pngMetaPath = path.join(srcDir, `${pageName}.meta`);
                if (fs.existsSync(pngMetaPath)) {
                    try {
                        const pm = JSON.parse(fs.readFileSync(pngMetaPath, 'utf8'));
                        if (pm.subMetas && pm.subMetas['6c48a']) {
                            texUuid = pm.subMetas['6c48a'].uuid || (pm.uuid + '@6c48a');
                        } else if (pm.uuid) {
                            texUuid = pm.uuid + '@6c48a';
                        }
                    } catch (e) {}
                }
            }

            // Try resolving bin/json UUIDs if metas already exist
            let binUuid = null;
            if (fs.existsSync(binPath + '.meta')) {
                try { binUuid = JSON.parse(fs.readFileSync(binPath + '.meta', 'utf8')).uuid; } catch (e) {}
            }
            let jsonUuid = null;
            if (jsonPath && fs.existsSync(jsonPath + '.meta')) {
                try { jsonUuid = JSON.parse(fs.readFileSync(jsonPath + '.meta', 'utf8')).uuid; } catch (e) {}
            }

            // Determine premultiplied alpha: explicit option > Spine 4.x atlas pma header > version default
            const pagePma = (atlas && atlas.pages && atlas.pages.length > 0) ? atlas.pages[0].pma : null;
            let premultipliedAlpha;
            if (typeof options.premultipliedAlpha === 'boolean') {
                premultipliedAlpha = options.premultipliedAlpha;
            } else if (typeof pagePma === 'boolean') {
                premultipliedAlpha = pagePma;
            } else {
                premultipliedAlpha = result.metadata.runtimeFamily !== '4.2';
            }

            const width = skeleton.skeleton ? Math.ceil(skeleton.skeleton.width || 100) : 100;
            const height = skeleton.skeleton ? Math.ceil(skeleton.skeleton.height || 100) : 100;
            const anchorX = (skeleton.skeleton && typeof skeleton.skeleton.x === 'number' && width > 0)
                ? (-skeleton.skeleton.x / width) : 0.5;
            const anchorY = (skeleton.skeleton && typeof skeleton.skeleton.y === 'number' && height > 0)
                ? (-skeleton.skeleton.y / height) : 0.5;

            const prefabContent = this.generateFastSpinePrefab(baseName, result.metadata, {
                binUuid,
                jsonUuid,
                texUuid,
                width,
                height,
                anchorX,
                anchorY,
                premultipliedAlpha,
                interpolateFrames: options.interpolateFrames !== false,
            });
            fs.writeFileSync(prefabPath, JSON.stringify(prefabContent, null, 2), 'utf8');
        }

        // Notify Cocos Editor AssetDB if in editor environment
        await this.refreshAssetDb(baseDir);

        return {
            binPath,
            jsonPath,
            prefabPath,
            metadata: result.metadata,
        };
    }

    /**
     * Generate Cocos Creator 3.8 .prefab structure for FastSpine
     */
    static generateFastSpinePrefab(name, metadata, extra = {}) {
        const animNames = metadata.animations ? metadata.animations.map(a => a.name) : [];
        const defaultAnim = animNames.length > 0 ? animNames[0] : 'default';
        const defaultSkin = metadata.skins && metadata.skins.length > 0 ? metadata.skins[0] : 'default';
        const width = extra.width || 100;
        const height = extra.height || 100;
        const anchorX = typeof extra.anchorX === 'number' ? extra.anchorX : 0.5;
        const anchorY = typeof extra.anchorY === 'number' ? extra.anchorY : 0.5;
        const premultipliedAlpha = extra.premultipliedAlpha !== false;
        const binUuid = extra.binUuid || null;
        const jsonUuid = extra.jsonUuid || null;
        const texUuid = extra.texUuid || null;

        const FAST_SPINE_CID = 'aa451f3U6pCh5/UMfb5syfK';

        return [
            {
                "__type__": "cc.Prefab",
                "_name": `${name}_fastspine`,
                "_objFlags": 0,
                "__editorExtras__": {},
                "_native": "",
                "data": {
                    "__id__": 1
                },
                "optimizationPolicy": 0,
                "persistent": false
            },
            {
                "__type__": "cc.Node",
                "_name": name,
                "_objFlags": 0,
                "__editorExtras__": {},
                "_parent": null,
                "_children": [],
                "_active": true,
                "_components": [
                    {
                        "__id__": 2
                    },
                    {
                        "__id__": 4
                    }
                ],
                "_prefab": {
                    "__id__": 6
                },
                "_lpos": {
                    "__type__": "cc.Vec3",
                    "x": 0,
                    "y": 0,
                    "z": 0
                },
                "_lrot": {
                    "__type__": "cc.Quat",
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "w": 1
                },
                "_lscale": {
                    "__type__": "cc.Vec3",
                    "x": 1,
                    "y": 1,
                    "z": 1
                },
                "_layer": 33554432
            },
            {
                "__type__": "cc.UITransform",
                "_name": "",
                "_objFlags": 0,
                "node": {
                    "__id__": 1
                },
                "_enabled": true,
                "__editorExtras__": {},
                "__prefab": {
                    "__id__": 3
                },
                "_contentSize": {
                    "__type__": "cc.Size",
                    "width": width,
                    "height": height
                },
                "_anchorPoint": {
                    "__type__": "cc.Vec2",
                    "x": anchorX,
                    "y": anchorY
                }
            },
            {
                "__type__": "cc.CompPrefabInfo",
                "fileId": "fastspine_uitransform"
            },
            {
                "__type__": FAST_SPINE_CID,
                "_name": "",
                "_objFlags": 0,
                "node": {
                    "__id__": 1
                },
                "_enabled": true,
                "__editorExtras__": {},
                "__prefab": {
                    "__id__": 5
                },
                "defaultAnimation": defaultAnim,
                "_defaultSkin": defaultSkin,
                "defaultSkin": defaultSkin,
                "loop": true,
                "timeScale": 1,
                "interpolateFrames": extra.interpolateFrames !== false,
                "enableBatch": true,
                "_premultipliedAlpha": premultipliedAlpha,
                "_srcBlendFactor": premultipliedAlpha ? 1 : 2,
                "_dstBlendFactor": 4,
                "_fastSpineData": binUuid ? { "__uuid__": binUuid } : null,
                "_texture": texUuid ? { "__uuid__": texUuid } : null,
                "fastSpineJson": jsonUuid ? { "__uuid__": jsonUuid } : null
            },
            {
                "__type__": "cc.CompPrefabInfo",
                "fileId": "fastspine_comp"
            },
            {
                "__type__": "cc.PrefabInfo",
                "root": {
                    "__id__": 1
                },
                "asset": {
                    "__id__": 0
                },
                "fileId": "fastspine_root",
                "instance": null,
                "targetOverrides": null,
                "nestedPrefabInstanceRoots": null
            }
        ];
    }

    /**
     * Refresh Cocos Creator AssetDB if Editor global is available
     */
    static async refreshAssetDb(folderPath) {
        if (typeof Editor !== 'undefined' && Editor.Message && Editor.Message.request) {
            try {
                // Convert absolute path to db:// url if inside project assets
                const projectPath = Editor.Project ? Editor.Project.path : '';
                const assetsDir = path.join(projectPath, 'assets');
                if (folderPath.startsWith(assetsDir)) {
                    const rel = path.relative(projectPath, folderPath).replace(/\\/g, '/');
                    const dbUrl = `db://${rel}`;
                    await Editor.Message.request('asset-db', 'refresh-asset', dbUrl);
                }
            } catch (err) {
                console.warn('[AssetExporter] Asset DB refresh warning:', err.message);
            }
        }
    }

    /**
     * Scan project assets for Spine files (.json containing skeleton or .skel)
     * @param {string} searchDir
     * @returns {Array<{ path: string, relativePath: string, name: string, hasAtlas: boolean, size: number }>}
     */
    static scanProjectSpines(searchDir) {
        const results = [];
        const scan = (dir) => {
            if (!fs.existsSync(dir)) return;
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name !== 'node_modules' && entry.name !== '.git' && entry.name !== 'temp') {
                        scan(fullPath);
                    }
                } else if (entry.isFile() && entry.name.endsWith('.json')) {
                    // Check if Spine skeleton
                    try {
                        const content = fs.readFileSync(fullPath, 'utf8');
                        if (content.length > 20 && (content.includes('"skeleton"') || content.includes('"bones"'))) {
                            const parsed = JSON.parse(content);
                            if (parsed.skeleton && Array.isArray(parsed.bones)) {
                                const baseName = path.basename(entry.name, '.json');
                                const hasAtlas = fs.existsSync(path.join(dir, `${baseName}.atlas`)) ||
                                                fs.existsSync(path.join(dir, `${baseName}.atlas.txt`));
                                const ver = SpineParser.detectVersion(parsed);
                                results.push({
                                    path: fullPath,
                                    name: baseName,
                                    hasAtlas,
                                    size: fs.statSync(fullPath).size,
                                    spineVersion: ver.raw,
                                    runtimeFamily: ver.runtimeFamily,
                                    animationsCount: parsed.animations ? Object.keys(parsed.animations).length : 0,
                                    skinsCount: parsed.skins ? (Array.isArray(parsed.skins) ? parsed.skins.length : Object.keys(parsed.skins).length) : 1,
                                });
                            }
                        }
                    } catch (e) {
                        // Not a spine JSON
                    }
                }
            }
        };
        scan(searchDir);
        return results;
    }
}

module.exports = {
    AssetExporter,
};
