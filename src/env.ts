/**
 * The environment this process was started with, and the one module that reads it.
 *
 * It is the live object, not a copy parsed at start: a session's child gets the whole of it, a test
 * points a root elsewhere before the module that reads it loads, and `daemon --plugin` sets a name
 * for everything after it. The names StitchMux itself answers to are listed here, so a new one is
 * declared in one place; everything else in it belongs to the system or to another program.
 */
interface ProcessEnvironment extends NodeJS.ProcessEnv {
  /** The machine config, in place of `~/.config/stitchmux/machine.json`. */
  STITCHMUX_CONFIG?: string;
  STITCHMUX_STATE_DIR?: string;
  STITCHMUX_DATA_DIR?: string;
  STITCHMUX_CACHE_DIR?: string;
  /** This machine's name in the fleet, over the one in its config. */
  STITCHMUX_RC_PREFIX?: string;
  /** The managed session this process runs in, and what lets it speak for that session. */
  STITCHMUX_SESSION?: string;
  STITCHMUX_ADDRESS?: string;
  STITCHMUX_CHAT_CREDENTIAL?: string;
  /** `1` or `true`: a host app owns the daemon, and nothing is installed into the system. */
  STITCHMUX_PLUGIN_MODE?: string;
  STITCHMUX_MACOS_APP_PATH?: string;
  STITCHMUX_MACOS_BUNDLE_ID?: string;
  STITCHMUX_SIGNING_IDENTITY?: string;
  STITCHMUX_OBSERVE_DEADLINE_MS?: string;
  /** The private home of a test run; no reader of the owner's journals starts under it. */
  STITCHMUX_TEST_HOME?: string;
}

export const processEnv: ProcessEnvironment = process.env;
