import { loadImageProcessingPipeline } from '@nvts/shared-core/libraries/image-pipeline';

/**
 * Loads the reusable Shared Core image I/O + color pipeline for float-RGBA workflows.
 * Existing PhotoMania RGBA8 import and color-management paths remain available through
 * SharedCoreImageIO and SharedCoreColorManagement where their specialized contracts fit better.
 */
export function loadPhotoManiaSharedImagePipeline() {
    return loadImageProcessingPipeline();
}
