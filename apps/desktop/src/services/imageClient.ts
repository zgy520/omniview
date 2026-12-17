import type {
  ImageDocumentInfo,
  ImageSiblingItem,
  ImageSiblingWindow,
  ImageSiblingWindowArgs,
} from '../types/image';
import { invokeDocumentAction, invokeProviderAction } from './contractClient';
import { isTauriRuntime } from './transport';

export const imageClient = {
  async imageGetInfo(docId: number): Promise<ImageDocumentInfo> {
    return invokeDocumentAction(docId, 'image.get_info', null);
  },

  /** Up to 2,000 images around the open one, by name. Viewers use `imageSiblingWindow`. */
  async imageListSiblings(docId: number): Promise<ImageSiblingItem[]> {
    return invokeDocumentAction(docId, 'image.list_siblings', null);
  },

  /**
   * A window of the images of the directory of the open one, in the order asked for. With a
   * `requestId` from `nextEngineRequestId`, the scan of a large directory can be cancelled.
   */
  async imageSiblingWindow(
    docId: number,
    args: ImageSiblingWindowArgs,
    requestId = 0,
  ): Promise<ImageSiblingWindow> {
    return invokeDocumentAction(docId, 'image.sibling_window', args, requestId);
  },

  async imagePrefetch(uris: string[]): Promise<void> {
    if (!isTauriRuntime() || uris.length === 0) return;
    await invokeProviderAction('image', 'image.prefetch', { uris });
  },
};
