import { createHmac } from 'node:crypto';
import type { IdentityVendor } from './apply.js';

/**
 * Smile ID adapter.
 *
 * WHY A VENDOR AND NOT OUR OWN FACE MATCHING
 *
 * Two reasons, neither about effort.
 *
 * First, accuracy on African faces. Generic face-matching models
 * have well documented error rates on darker skin, which for a
 * product whose entire user base is Ghanaian is not an edge case,
 * it is the population. Smile ID trains on African faces and
 * checks against Ghana's own ID authority database.
 *
 * Second, biometric data is SENSITIVE personal data under the
 * Data Protection Act, 2012. The less of it we touch and the less
 * time we hold it, the better. Frames pass through this adapter
 * and are never written anywhere.
 *
 * Set SMILE_PARTNER_ID, SMILE_API_KEY and SMILE_ENV to enable.
 * Without them the application flow queues verifications for a
 * human instead of silently passing them.
 */
export class SmileIdVendor implements IdentityVendor {
  readonly name = 'smile_id';

  constructor(
    private readonly partnerId: string,
    private readonly apiKey: string,
    private readonly env: 'sandbox' | 'production',
  ) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): SmileIdVendor | undefined {
    const partnerId = env.SMILE_PARTNER_ID;
    const apiKey = env.SMILE_API_KEY;
    if (!partnerId || !apiKey) return undefined;
    return new SmileIdVendor(partnerId, apiKey, env.SMILE_ENV === 'production' ? 'production' : 'sandbox');
  }

  private get baseUrl(): string {
    return this.env === 'production'
      ? 'https://api.smileidentity.com/v1'
      : 'https://testapi.smileidentity.com/v1';
  }

  /** Smile ID authenticates each request with an HMAC over timestamp + partner id. */
  private signature(timestamp: string): string {
    return createHmac('sha256', this.apiKey)
      .update(timestamp)
      .update(this.partnerId)
      .update('sid_request')
      .digest('base64');
  }

  async submitBiometricKyc(input: {
    jobId: string;
    idType: string;
    idNumber: string;
    firstName: string;
    lastName: string;
    images: string[];
  }) {
    const timestamp = new Date().toISOString();

    // image_type_id 2 = base64 selfie, 6 = base64 liveness frame.
    // The first frame is the primary image; the rest prove liveness.
    const images = input.images.map((data, i) => ({
      image_type_id: i === 0 ? 2 : 6,
      image: data.replace(/^data:image\/\w+;base64,/, ''),
    }));

    const res = await fetch(`${this.baseUrl}/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source_sdk: 'rest_api',
        signature: this.signature(timestamp),
        timestamp,
        partner_id: this.partnerId,
        partner_params: {
          job_id: input.jobId,
          user_id: input.jobId,
          job_type: 1, // Biometric KYC
        },
        id_info: {
          country: 'GH',
          id_type: input.idType,
          id_number: input.idNumber,
          first_name: input.firstName,
          last_name: input.lastName,
          entered: 'true',
        },
        images,
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      throw new Error(`Smile ID returned ${res.status}`);
    }

    const body = (await res.json()) as {
      SmileJobID?: string;
      ResultCode?: string;
      ResultText?: string;
      Actions?: {
        Liveness_Check?: string;
        Selfie_To_ID_Card_Compare?: string;
        Selfie_To_ID_Authority_Compare?: string;
        Verify_ID_Number?: string;
      };
    };

    const actions = body.Actions ?? {};
    const passedish = (v?: string) => (v ? /^(Passed|Approved|Exact Match|Completed)$/i.test(v) : undefined);

    const liveness = passedish(actions.Liveness_Check);
    const faceMatch =
      passedish(actions.Selfie_To_ID_Authority_Compare) ?? passedish(actions.Selfie_To_ID_Card_Compare);

    // Anything that is not a clear pass or a clear fail goes to a
    // human. Guessing on an ambiguous biometric result means either
    // letting a fraudster through or locking out a real merchant,
    // and both are worse than a day's wait.
    const status =
      liveness === true && faceMatch === true
        ? 'passed'
        : liveness === false || faceMatch === false
          ? 'failed'
          : 'manual_review';

    return {
      providerJobId: body.SmileJobID ?? input.jobId,
      status: status as 'passed' | 'failed' | 'manual_review',
      livenessPassed: liveness,
      faceMatchPassed: faceMatch,
      idAuthorityChecked: passedish(actions.Verify_ID_Number),
      resultCode: body.ResultCode,
      resultText: body.ResultText,
    };
  }
}
