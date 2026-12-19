import {
  appsByIdPublishPost,
  appsByIdPublishstatusGet,
} from "@/generated/daemon/sdk.gen";
import type { AppsByIdPublishPostResponse } from "@/generated/daemon/types.gen";

export async function publishApp(
  assistantId: string,
  appId: string,
): Promise<AppsByIdPublishPostResponse> {
  const { data: result } = await appsByIdPublishPost({
    path: { assistant_id: assistantId, id: appId },
    throwOnError: true,
  });

  if (result.success && !result.publicUrl) {
    try {
      const { data: status } = await appsByIdPublishstatusGet({
        path: { assistant_id: assistantId, id: appId },
        throwOnError: true,
      });
      if (status.publicUrl) {
        result.publicUrl = status.publicUrl;
      }
      if (status.deploymentId && !result.deploymentId) {
        result.deploymentId = status.deploymentId;
      }
    } catch {
    }
  }

  return result;
}
