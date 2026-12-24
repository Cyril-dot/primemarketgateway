/**
 * Both Flutterwave adapters.
 *
 * v4 is current. v3 is what most Ghanaian merchants already hold
 * credentials for, and its direct mobile-money charge is the reason to
 * keep it: server to server, no hosted checkout, so the customer never
 * meets a Flutterwave page.
 */
export { FlutterwaveProviderV4 } from './v4/index.js';
export { FlutterwaveProviderV3 } from './v3/index.js';
