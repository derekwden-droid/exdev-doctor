/**
 * Programmatic API.
 *
 * The CLI is a thin wrapper over `diagnose()`; everything it knows is available here.
 */
export { diagnose, exitCodeFor, DiagnoseError } from './diagnose.js';
export { probeRename, probePair, classifyError, OK, EXDEV, UNWRITABLE, ERROR, UNKNOWN } from './probe.js';
export { describeDevice, sameDevice, realPath } from './device.js';
export { collectLocations, which, runTool, nearestExistingDir, stripAnsi } from './locations.js';
export { renderText, renderJson } from './report.js';
export { adviceFor } from './advice.js';
