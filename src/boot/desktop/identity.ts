/**
 * The optional window onto StitchMux. It is its own bundle and process: the daemon, the launcher
 * (`stitchmux.app`) and every session work the same whether it is installed or not.
 */
export const DESKTOP_APP = {
  name: 'StitchMux Desktop',
  bundleId: 'com.stitchmux.desktop',
  executable: 'StitchMuxDesktop',
  minimumSystem: '14.4',
} as const;
