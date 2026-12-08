import { stripTerminalEscapes } from '../../skills/sanitize.ts';

export const managerAuditEnv = 'SKM_MANAGER_AUDIT_CHANNEL';
const requestType = 'skm:audit-request';
const responseType = 'skm:audit-response';
let nextId = 0;

export interface ManagerAuditRequest {
  type: typeof requestType;
  id: number;
  message: string;
  details: string;
}

export type ManagerAuditApproval = (request: ManagerAuditRequest) => Promise<boolean>;

export function isManagerAuditRequest(value: unknown): value is ManagerAuditRequest {
  return (
    !!value &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === requestType &&
    'id' in value &&
    typeof value.id === 'number' &&
    'message' in value &&
    typeof value.message === 'string' &&
    'details' in value &&
    typeof value.details === 'string'
  );
}

export function managerAuditResponse(id: number, approved: boolean) {
  return { type: responseType, id, approved };
}

/** Only manager subprocesses route prompts here. An interrupted channel never grants consent. */
export function requestManagerAuditApproval(
  prompt: () => { message: string; details: string }
): Promise<boolean> | undefined {
  if (process.env[managerAuditEnv] !== '1') return undefined;
  if (!process.connected || !process.send) return Promise.resolve(false);
  const { message, details } = prompt();
  return new Promise((resolve) => {
    const id = ++nextId;
    const finish = (approved: boolean) => {
      process.off('message', receive);
      process.off('disconnect', disconnected);
      resolve(approved);
    };
    const receive = (value: unknown) => {
      if (
        value &&
        typeof value === 'object' &&
        'type' in value &&
        value.type === responseType &&
        'id' in value &&
        value.id === id
      ) {
        finish('approved' in value && value.approved === true);
      }
    };
    const disconnected = () => finish(false);
    process.on('message', receive);
    process.once('disconnect', disconnected);
    const request: ManagerAuditRequest = {
      type: requestType,
      id,
      message: stripTerminalEscapes(message),
      details: stripTerminalEscapes(details).slice(0, 100_000),
    };
    process.send!(request, (error) => {
      if (error) finish(false);
    });
  });
}
