import { FetchHttpClient } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { Effect, Layer } from "effect";
import { Result, VehicleError } from "./lib/responses";
import { BlueLinkyService, SeatTemperature } from "./services/BlueLinkyService";
import { AuthorizationMiddleware, AuthorizationMiddlewareLive } from "./middleware/authorization";

// Definition

class BaseApi extends HttpApiGroup.make("base") // ↩
  .add(HttpApiEndpoint.get("root", "/", { success: Result })) {}

class AuthorizedApi extends HttpApiGroup.make("authorized")
  .add(HttpApiEndpoint.post("ping", "/ping", { success: Result, error: VehicleError }))
  .add(HttpApiEndpoint.post("start", "/start", { success: Result, error: VehicleError }))
  .add(HttpApiEndpoint.post("lock", "/lock", { success: Result, error: VehicleError }))
  .add(HttpApiEndpoint.post("lights", "/lights", { success: Result, error: VehicleError }))
  .middleware(AuthorizationMiddleware) {}

export class AppApi extends HttpApi.make("AppApi") // ↩
  .add(BaseApi)
  .add(AuthorizedApi) {}

// Live

const AuthorizedApiLive = HttpApiBuilder.group(
  AppApi,
  "authorized",
  Effect.fn(function* (handlers) {
    const service = yield* BlueLinkyService;
    return handlers // ↩
      .handle("ping", PingLive(service))
      .handle("start", StartLive(service))
      .handle("lock", LockLive(service))
      .handle("lights", LightsLive(service));
  }),
);

const BaseApiLive = HttpApiBuilder.group(AppApi, "base", (handlers) =>
  handlers // ↩
    .handle("root", () => Effect.succeed(Result.Neutral)),
);

const PingLive = ({ fetchLocation }: BlueLinkyService["Service"]) =>
  Effect.fn("ping")(function* () {
    yield* fetchLocation;
    return Result.Success;
  });

const LockLive = ({ lock }: BlueLinkyService["Service"]) =>
  Effect.fn("lock")(function* () {
    yield* lock();
    return Result.Success;
  });

const LightsLive = ({ lights }: BlueLinkyService["Service"]) =>
  Effect.fn("lights")(function* () {
    yield* lights();
    return Result.Success;
  });

const StartLive = ({ start }: BlueLinkyService["Service"]) =>
  Effect.fn("start")(function* () {
    yield* start({
      airTemperature: 74,
      defrost: true,
      driverSeatHeater: SeatTemperature.High,
      passengerSeatHeater: SeatTemperature.Low,
    });
    return Result.Success;
  });

export const AppApiHandlers = HttpApiBuilder.layer(AppApi).pipe(
  Layer.provide(BaseApiLive),
  Layer.provide(AuthorizedApiLive),
  Layer.provide(AuthorizationMiddlewareLive),
);

export const AppApiLive = AppApiHandlers.pipe(
  Layer.provide(BlueLinkyService.layer),
  Layer.provide(FetchHttpClient.layer),
);
