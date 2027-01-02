import { configSetPost } from "@/generated/daemon/sdk.gen";

export async function applyRename(
  assistantId: string,
  newName: string,
): Promise<boolean> {
  const name = newName.trim();
  if (!name) {
    return false;
  }
  try {
    const result = await configSetPost({
      path: { assistant_id: assistantId },
      body: { path: "identity.name", value: name },
      throwOnError: false,
    });
    return result.response.ok;
  } catch {
    return false;
  }
}
