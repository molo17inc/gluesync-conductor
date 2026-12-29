// Gluesync Control (the `gluesync` command and the Windows Control window)
// updates, restores and rolls back the stack on its own: it stops Core Hub,
// rewrites the compose file and runs `compose up`. Its lock is on the host
// (/var/lib/gluesync, C:\ProgramData\MOLO17\Gluesync), which this container
// does not mount, so while it works it also writes this marker in the install
// folder, refreshes its heartbeat and removes it at the end. Recreating a
// service or rewriting the compose file meanwhile made its updates fail with
// "No such container" and lost its compose writes.
const CONTROL_OPERATION_FILE = '.gluesync-control-operation.json';

export default CONTROL_OPERATION_FILE;
