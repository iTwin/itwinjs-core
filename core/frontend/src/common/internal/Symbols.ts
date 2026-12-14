/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Utils
 */

/** @internal */
export const _implementationProhibited = Symbol.for("Implementations of this interface can only be obtained from the containing package");

function sym(name: string): string {
  return `${name}_core-frontend_INTERNAL_ONLY_DO_NOT_USE`;
}

export const _accumulator = Symbol.for(sym("accumulator"));
export const _attachToViewport = Symbol.for(sym("attachToViewport"));
/** @internal */
export const _backingView = Symbol.for(sym("backingView"));
export const _batch = Symbol.for(sym("batch"));
export const _branch = Symbol.for(sym("branch"));
/** @internal */
export const _callIpcChannel = Symbol.for(sym("callIpcChannel"));
export const _detachFromViewport = Symbol.for(sym("detachFromViewport"));
export const _excludedElements = Symbol.for(sym("excludedElements"));
export const _featureTable = Symbol.for(sym("featureTable"));
/** @internal */
export const _getModelClip = Symbol.for(sym("getModelClip"));
export const _getPlanarClipMaskState = Symbol.for(sym("getPlanarClipMaskState"));
export const _invalidateTileTreeRef = Symbol.for(sym("invalidateTileTreeRef"));
/** @internal */
export const _invalidateRenderedSymbologyOverrides = Symbol.for(sym("invalidateRenderedSymbologyOverrides"));
export const _loadModels = Symbol.for(sym("loadModels"));
export const _nodes = Symbol.for(sym("nodes"));
export const _onScheduleScriptReferenceChanged = Symbol.for(sym("onScheduleScriptReferenceChanged"));
export const _replaceTileTree = Symbol.for(sym("replaceTileTree"));
export const _replacedTileTree = Symbol.for(sym("replacedTileTree"));
export const _requestSnap = Symbol.for(sym("requestSnap"));
export const _renderSystem = Symbol.for(sym("renderSystem"));
/** @internal */
export const _scheduleScriptReference = Symbol.for(sym("scheduleScriptReference"));
export const _textures = Symbol.for(sym("textures"));
export const _transformCenter = Symbol.for(sym("transformCenter"));
export const _transforms = Symbol.for(sym("transforms"));
export const _treeRefs = Symbol.for(sym("treeRefs"));
