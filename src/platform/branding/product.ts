/**
 * The product name (BRD-01). It lives in this one place because the name may still change: copy
 * that names the product (emails, notifications, the OpenAPI title, the development sender) uses
 * these constants instead of the literal name. The web app keeps its own copy in `src/app/brand.ts`.
 */

/** The short name, for running text: "Buka BILO", "akun BILO-mu". */
export const PRODUCT_NAME = 'BILO';

/** The full name, where a full name is needed: email footers, the API title, the email sender. */
export const PRODUCT_FULL_NAME = 'BILO by Duta Firza';
