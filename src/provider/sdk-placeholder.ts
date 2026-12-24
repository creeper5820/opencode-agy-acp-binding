export function createOpencodeAgyAcpBinding(): {
  languageModel(modelId: string): never;
} {
  return {
    languageModel(modelId: string): never {
      throw new Error(
        `opencode-agy-acp-binding provider hook was not registered before requesting model "${modelId}".`,
      );
    },
  };
}

export default createOpencodeAgyAcpBinding;
