export interface SourceIdentity {
  readonly targetUserId: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly transport: string;
}
export function createSource(source: SourceIdentity): Readonly<SourceIdentity> {
  for (const key of ['targetUserId', 'connectionId', 'deviceId', 'transport'] as const) {
    if (typeof source[key] !== 'string' || !source[key].trim()) throw new TypeError(`Missing source ${key}`);
  }
  return Object.freeze({ targetUserId: source.targetUserId, connectionId: source.connectionId, deviceId: source.deviceId, transport: source.transport });
}
