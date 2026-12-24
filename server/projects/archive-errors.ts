import type { MissingArchiveAsset } from '../../shared/types.ts';

export class ArchiveTooLarge extends Error {
  constructor() {
    super('Archive exceeds maximum allowed size');
  }
}

export class MissingArchiveAssetsError extends Error {
  readonly missingAssets: MissingArchiveAsset[];

  constructor(missingAssets: MissingArchiveAsset[]) {
    super('Project bundle is missing referenced files. Restore them and retry.');
    this.missingAssets = missingAssets;
  }
}
