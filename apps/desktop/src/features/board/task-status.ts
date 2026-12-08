import type { TaskStatus } from "@braid/protocol-ts";

/** Whether the task is starting or actively running a turn. */
export function isTaskRunning(status: TaskStatus) {
  return status === "starting" || status === "running";
}
