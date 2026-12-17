import type { ModelId } from "./models";
import type { Usage } from "./common";

export interface ImageGenerateParams {
  model: ModelId;
  prompt: string;
  /**
   * Output dimensions as "<width>x<height>" (default "1024x1024").
   * Note: the API uses a single `size` field, NOT separate width/height.
   */
  size?: string;
  /**
   * Source image for edit models: an https URL or a `data:` URI. (Multipart
   * file parts are also accepted by the API, but this method sends JSON.)
   */
  image?: string;
}

export interface ImageResponse {
  success: boolean;
  imageUrl: string;
  usage: Usage;
  metadata: {
    model: string;
    latencyMs: number;
    requestId: string;
  };
}
