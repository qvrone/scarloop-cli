export const SANDBOX_LABEL = 'org.scarloop.sandbox';
export const SANDBOX_LABEL_VALUE = 'v1';
export const SANDBOX_EXPIRES_LABEL = 'org.scarloop.sandbox.expires-at-ms';
export const SANDBOX_TASK_LABEL = 'org.scarloop.sandbox.task';
/** TB-2c attempt 2: the lease fence a container was allocated under. A takeover removes containers with an older (or no) fence. */
export const SANDBOX_FENCE_LABEL = 'org.scarloop.sandbox.fence';
export const SANDBOX_NAME_PATTERN = /^scarloop-sbx-[0-9a-f]{32}$/;
export const WORKSPACE_ROOT = '/workspace';
