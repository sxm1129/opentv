import * as brand from '../../shared/brand.ts';
import { fileURLToPath } from 'node:url';

// esbuild cannot tree-shake properties of the shared BRAND object. Project it
// once at the module boundary so imports through shared utilities use the same
// constants as desktop/src. Keep derived exports separate for tree shaking.
export const mainBrand = {
  name: 'main-brand',
  setup(builder) {
    const source = fileURLToPath(new URL('../../shared/brand.ts', import.meta.url));
    builder.onLoad({ filter: /[\\/]brand\.ts$/ }, ({ path }) => {
      if (path !== source) return;
      const { displayName, artifactPrefix, repositorySlug, internal, legacy } = brand.BRAND;
      const { macBundleBaseName, macExecutableName, winExecutableName, linuxExecutableName, sentryReleasePrefix, profileName, candidateProfileName } = internal;
      const { displayNames, macBundleNames } = legacy;
      const constants = {
        ...brand,
        BRAND: {
          displayName, artifactPrefix, repositorySlug,
          internal: { macBundleBaseName, macExecutableName, winExecutableName, linuxExecutableName, sentryReleasePrefix, profileName, candidateProfileName },
          legacy: { displayNames, macBundleNames },
        },
      };
      return {
        contents: Object.entries(constants)
          .filter(([, value]) => typeof value !== 'function')
          .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`)
          .join('\n'),
        loader: 'js',
      };
    });
  },
};
