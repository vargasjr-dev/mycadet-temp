/** Request boundary shared by one-shot and persistent gateway calls. */
type GatewayRequest = (
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;
interface GatewayTransport {
  call: GatewayRequest;
  persistent: GatewayRequest;
}
export let gatewayTransportForTests: GatewayTransport | undefined;
export function setGatewayTransportForTests(
  transport: GatewayTransport | undefined,
): void {
  gatewayTransportForTests = transport;
}
