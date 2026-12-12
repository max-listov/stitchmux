import {
  STITCHMUX_NATIVE_STREAM_COMMAND,
  STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES,
  STITCHMUX_NATIVE_STREAM_PROFILE,
} from '../src/control/schema/nativeStreamContract.ts';

/** Source of the published native-stream.json and its editor types. */
export default {
  profile: STITCHMUX_NATIVE_STREAM_PROFILE,
  command: STITCHMUX_NATIVE_STREAM_COMMAND,
  protocol: 'stable-cursor-ndjson/v1',
  stdinBytes: STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES,
  frameBytes: STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  heartbeatMs: STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS,
};
