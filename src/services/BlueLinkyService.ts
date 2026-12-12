import {
  Array,
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Result,
  Schedule,
  Schema,
  SchemaTransformation,
  pipe,
} from "effect";
import { BlueLinky } from "bluelinky";
import { Headers, HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import { VehicleError } from "../lib/responses";
import { fromRejection, fromThrown, isTemporary } from "./vehicleErrors";

export type BlueLinkyConfig = ConstructorParameters<typeof BlueLinky>[0];

export interface StartOptions {
  airTemperature: number;
  defrost: boolean;
  driverSeatHeater: SeatTemperature;
  passengerSeatHeater: SeatTemperature;
}

export enum SeatTemperature {
  High = 8,
  Medium = 7,
  Low = 6,
}

/** Parses one of two strings into a success or a failure, for bluelinky methods that resolve either way. */
const ResultFromLiterals = <const S extends string, const F extends string>(success: S, failure: F) =>
  Schema.Literals([success, failure]).pipe(
    Schema.decodeTo(
      Schema.Result(Schema.Literal(success), Schema.Literal(failure)),
      SchemaTransformation.transform({
        decode: (value): Result.Result<S, F> => (value === success ? Result.succeed(success) : Result.fail(failure)),
        encode: (result): S | F => Result.merge(result),
      }),
    ),
  );

const LoginResult = ResultFromLiterals("login good", "login bad");

/** Retries a temporary failure once, after a short pause. */
const retryOnce = <A, R>(effect: Effect.Effect<A, VehicleError, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Hyundai request failed").pipe(
        Effect.annotateLogs({ message: error.message, status: error.status, code: error.code }),
      ),
    ),
    Effect.retry({ times: 1, while: isTemporary, schedule: Schedule.spaced("1 second") }),
  );

const make = Effect.gen(function* () {
  const config: BlueLinkyConfig = {
    username: yield* Config.String("BLUELINKY_USERNAME"),
    password: yield* Config.String("BLUELINKY_PASSWORD"),
    brand: yield* Config.Literals(["hyundai", "kia"], "BLUELINKY_BRAND"),
    region: yield* Config.Literal("US", "BLUELINKY_REGION"),
    pin: yield* Config.String("BLUELINKY_PIN"),
    autoLogin: false,
  };

  const httpClient = yield* HttpClient.HttpClient;

  const fetchClient = yield* pipe(
    Effect.gen(function* () {
      const client = new BlueLinky(config);
      yield* Effect.logInfo("> BlueLinky client created");
      const response = yield* Effect.tryPromise({ try: () => client.login(), catch: fromThrown });
      const result = yield* Schema.decodeUnknownEffect(LoginResult)(response).pipe(Effect.orDie);
      yield* Effect.fromResult(result).pipe(
        Effect.mapError(() => new VehicleError({ message: "BlueLink login failed" })),
      );
      yield* Effect.logInfo("< BlueLinky client ready");
      return client;
    }),
    retryOnce,
    Effect.withSpan("fetchClient"),
    Effect.cached, // creates the client lazily, but only once
  );

  const fetchVehicle = yield* pipe(
    Effect.gen(function* () {
      const client = yield* fetchClient;
      yield* Effect.logInfo("> Fetching vehicles");
      const vehicles = yield* Effect.tryPromise({
        try: () => client.getVehicles(), // a GET, which bluelinky's HTTP client already retries
        catch: fromThrown,
      });
      const vehicle = yield* Option.match(Array.get(vehicles, 0), {
        onNone: () => Effect.fail(new VehicleError({ message: "No BlueLink vehicles found" })),
        onSome: Effect.succeed,
      });
      yield* Effect.logInfo(`< Fetched vehicle ${vehicle.vin()}`);
      return vehicle;
    }),
    Effect.withSpan("fetchVehicle"),
    Effect.cached,
  );

  const post = Effect.fn("BlueLinkyService.post")(function* (
    path: string,
    options: HttpClientRequest.Options.NoUrl = {},
  ) {
    const vehicle = yield* fetchVehicle;
    const defaultHeaders: Headers.Input =
      // @ts-ignore
      vehicle.getDefaultHeaders();

    return yield* httpClient
      .post(`https://api.telematics.hyundaiusa.com${path}`, {
        ...options,
        headers: pipe(
          Headers.fromInput(defaultHeaders),
          Headers.set("content-type", "application/json"),
          Headers.merge(Headers.fromInput(options.headers)),
        ),
      })
      .pipe(
        Effect.mapError(fromThrown),
        Effect.flatMap((response) =>
          response.status === 200
            ? Effect.succeed(response)
            : response.text.pipe(
                Effect.orElseSucceed(() => ""),
                Effect.flatMap((body) => Effect.fail(fromRejection(response.status, body))),
              ),
        ),
        retryOnce,
      );
  });

  return {
    lights: Effect.fn("BlueLinkyService.lights")(function* () {
      const vehicle = yield* fetchVehicle;
      yield* Effect.logInfo("Sending lights-only request");

      const res = yield* post("/ac/v2/rcs/rhl/light", {
        body: HttpBody.jsonUnsafe({
          userName: vehicle.userConfig.username,
          vin: vehicle.vehicleConfig.vin,
        }),
      });

      yield* Effect.logInfo("Lights-only request accepted").pipe(Effect.annotateLogs({ status: res.status }));
    }),
    lock: Effect.fn("BlueLinkyService.lock")(function* () {
      const vehicle = yield* fetchVehicle;
      yield* Effect.logInfo("Sending lock request");
      yield* pipe(
        Effect.gen(function* () {
          // BlueLinky's lock() discards non-200 responses. Use its US transport to retain token refresh.
          const transport = vehicle as unknown as {
            getDefaultHeaders(): Record<string, string>;
            _request(path: string, options: { method: "POST"; headers: Record<string, string>; body: string }):
              Promise<{ statusCode: number; body: unknown }>;
          };
          const response = yield* Effect.tryPromise({
            try: () =>
              // _request inserts the slash between the base URL and this path.
              transport._request("ac/v2/rcs/rdo/off", {
                method: "POST",
                headers: transport.getDefaultHeaders(),
                body: new URLSearchParams({
                  userName: vehicle.userConfig.username ?? "",
                  vin: vehicle.vehicleConfig.vin,
                }).toString(),
              }),
            catch: fromThrown,
          });
          if (response.statusCode !== 200) {
            return yield* Effect.fail(fromRejection(response.statusCode, response.body));
          }
        }),
        retryOnce,
      );
      yield* Effect.logInfo("Lock request accepted");
    }),
    fetchLocation: Effect.gen(function* () {
      const vehicle = yield* fetchVehicle;
      yield* Effect.logInfo(`> Fetching location`);
      const location = yield* Effect.tryPromise({
        try: () => vehicle.location(), // a GET, which bluelinky's HTTP client already retries
        catch: fromThrown,
      });
      yield* Effect.logInfo(`< Fetched location`);
      return location;
    }),
    start: Effect.fn("BlueLinkyService.start")(function* (options: StartOptions) {
      const vehicle = yield* fetchVehicle;

      const requestConfig = {
        airTemp: { unit: 1, value: String(options.airTemperature) },
        defrost: options.defrost,
        heating1: +options.defrost,
        seatHeaterVentInfo: {
          drvSeatHeatState: options.driverSeatHeater,
          astSeatHeatState: options.passengerSeatHeater,
        },
        Ims: 0,
        airCtrl: 1,
        username: vehicle.userConfig.username,
        vin: vehicle.vehicleConfig.vin,
        igniOnDuration: 10,
      };

      yield* Effect.logInfo("Sending remote start request");

      const res = yield* post("/ac/v2/rcs/rsc/start", {
        headers: { offset: "-4" },
        body: HttpBody.jsonUnsafe(requestConfig),
      });

      yield* Effect.logInfo("Remote start request accepted").pipe(Effect.annotateLogs({ status: res.status }));
    }),
  };
});

export class BlueLinkyService extends Context.Service<BlueLinkyService, Effect.Success<typeof make>>()(
  "shortkeys/services/BlueLinkyService",
) {
  static readonly layer = Layer.effect(BlueLinkyService, make);
}
