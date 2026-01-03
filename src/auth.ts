import { createHmac, createHash } from "crypto";

export async function verifySignature(req: Request, config: any): Promise<boolean> {
  const authHeader = req.headers.get("Authorization");
  
  if (!authHeader) {
    return false;
  }

  try {
    // Parse AWS Signature Version 4
    const authMatch = authHeader.match(/AWS4-HMAC-SHA256 Credential=([^\/]+)\/(\d+)\/([^\/]+)\/([^\/]+)\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=(.+)/);
    
    if (!authMatch) {
      return false;
    }

    const [, accessKey, dateStamp, region, service, signedHeaders, providedSignature] = authMatch;
    
    const secretKey = config.credentials[accessKey];
    if (!secretKey) {
      return false;
    }

    // Get x-amz-date
    const amzDate = req.headers.get("x-amz-date");
    if (!amzDate) {
      return false;
    }

    const url = new URL(req.url);
    const canonicalUri = url.pathname || "/";
    
    // Build canonical query string
    const params = Array.from(url.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b));
    const canonicalQueryString = params.map(([k, v]) => 
      `${encodeURIComponent(k)}=${encodeURIComponent(v)}`
    ).join("&");

    // Build canonical headers
    const headerNames = signedHeaders.split(";").sort();
    const canonicalHeaders = headerNames.map(name => {
      const value = req.headers.get(name);
      return `${name}:${value?.trim() || ""}\n`;
    }).join("");

    // Get payload hash
    const payloadHash = req.headers.get("x-amz-content-sha256") || 
      createHash("sha256").update("").digest("hex");

    // Build canonical request
    const canonicalRequest = [
      req.method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join("\n");

    // Hash canonical request
    const hashedCanonicalRequest = createHash("sha256")
      .update(canonicalRequest)
      .digest("hex");

    // Build string to sign
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      hashedCanonicalRequest
    ].join("\n");

    // Calculate signing key
    let kDate = createHmac("sha256", `AWS4${secretKey}`).update(dateStamp).digest();
    let kRegion = createHmac("sha256", kDate).update(region).digest();
    let kService = createHmac("sha256", kRegion).update(service).digest();
    let kSigning = createHmac("sha256", kService).update("aws4_request").digest();
    
    // Calculate signature
    const signature = createHmac("sha256", kSigning)
      .update(stringToSign)
      .digest("hex");

    return signature === providedSignature;
  } catch (error) {
    console.error("Auth error:", error);
    return false;
  }
}

