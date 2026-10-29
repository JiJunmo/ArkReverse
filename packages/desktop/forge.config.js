export default {
  packagerConfig: {
    name: "ArkReverse",
    executableName: "ArkReverse",
    appBundleId: "com.arkreverse.desktop",
    appCategoryType: "public.app-category.developer-tools",
    asar: true,
    prune: true,
    extraResource: ["../workbench/web"],
  },
  hooks: {
    postPackage: async (_config, result) => {
      process.stdout.write(`ArkReverse packaged at ${result.outputPaths.join(", ")}\n`);
    },
  },
};
