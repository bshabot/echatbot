// netlify/lib/browserHeaders.mjs
//
// Browser-like headers SSP's gateways expect (captured from a real HAR).
// The QA tool (AWS API Gateway) and the SSP API reject plain server-to-server
// calls without them. Shared by ssp-proxy.mjs and ssp-image-proxy.mjs.

export const SSP_BROWSER_HEADERS = {
  accept: "application/json, text/plain, */*",
  "accept-language": "en-US,en;q=0.9",
  origin: "https://skumanager.cloud.jewels.com",
  referer: "https://skumanager.cloud.jewels.com/",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36",
  "sec-ch-ua": '"Not=A?Brand";v="99", "Google Chrome";v="151", "Chromium";v="151"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "cross-site",
};
