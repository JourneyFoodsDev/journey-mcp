/** Public listing facts. No secrets. */
export const SERVER_VERSION = '0.2.1';
export const WEBSITE_URL = 'https://journeyfoods.io';
export const PRIVACY_POLICY_URL = 'https://www.journeyfoods.io/privacy-policy';
export const TERMS_OF_SERVICE_URL = 'https://www.journeyfoods.io/terms-and-conditions';
export const DOCS_URL = 'https://www.journeyfoods.io/mcp';
/** Informational docs for data-access limits. Tool results use this URL and no plan or checkout link. */
export const LIMITS_INFO_URL = DOCS_URL;

/**
 * Published Journey wordmark. It is 962 by 276, not a square.
 * A 512px square mark is not on journeyfoods.io yet.
 */
export const SERVER_ICON = {
  src: 'https://www.journeyfoods.io/images/journey-logo.png',
  mimeType: 'image/png' as const,
  sizes: ['962x276'],
};

export const SERVER_DESCRIPTION =
  'Food and CPG supplier, ingredient, commodity and novel ingredient prices from Journey Foods. Writes save only after explicit confirmation and are not sent to suppliers.';

export const SERVER_CARD = {
  serverInfo: {
    name: 'journey-ai',
    title: 'Journey AI',
    version: SERVER_VERSION,
  },
  description: SERVER_DESCRIPTION,
  websiteUrl: WEBSITE_URL,
  privacyPolicyUrl: PRIVACY_POLICY_URL,
  termsOfServiceUrl: TERMS_OF_SERVICE_URL,
  documentationUrl: DOCS_URL,
  icons: [SERVER_ICON],
};

/** Root discovery. Kept free of dataset words so the worker root stays a pointer, not a data response. */
export function publicDiscovery(mcpUrl: string, oauthConfigured: boolean) {
  return {
    name: 'Journey AI',
    version: SERVER_VERSION,
    mcp: mcpUrl,
    auth: oauthConfigured ? (['api_key', 'oauth'] as const) : (['api_key'] as const),
    websiteUrl: WEBSITE_URL,
    privacyPolicyUrl: PRIVACY_POLICY_URL,
    termsOfServiceUrl: TERMS_OF_SERVICE_URL,
    icon: SERVER_ICON.src,
    docs: DOCS_URL,
  };
}
