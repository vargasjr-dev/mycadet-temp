export type RouteResult = {
  assistantId: string;
  routeSource: "default" | "phone_number";
};

export type RouteRejection = {
  rejected: true;
  reason: string;
};

export type RoutingOutcome = RouteResult | RouteRejection;
