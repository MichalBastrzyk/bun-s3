import { describe, test, beforeEach, afterEach, expect } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { createHash, createHmac } from "crypto"
import { router } from "../src/router"

type Config = {
  dataPath: string
  port: number
  credentials: Record<string, string>
}

const accessKey = "minioadmin"
const secretKey = "minioadmin"
const region = "us-east-1"
const service = "s3"
const baseHost = "s3.local"

function makeUrl(path: string): string {
  return `http://${baseHost}${path}`
}

async function callRouter(
  path: string,
  config: Config,
  init: RequestInit = {}
): Promise<Response> {
  const request = new Request(makeUrl(path), init)
  return router(request, config)
}

function createSignedRequest(path: string, init: RequestInit = {}): Request {
  const method = (init.method ?? "GET").toUpperCase()
  const url = new URL(makeUrl(path))
  const rawBody = init.body
  if (rawBody && typeof rawBody !== "string") {
    throw new Error("Signed request helper expects string bodies")
  }
  const body = (rawBody as string | undefined) ?? ""
  const amzDate = "20240101T000000Z"
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = createHash("sha256").update(body).digest("hex")
  const headers = new Headers(init.headers ?? {})
  headers.set("x-amz-date", amzDate)
  headers.set("x-amz-content-sha256", payloadHash)
  const signedHeaderNames = ["x-amz-content-sha256", "x-amz-date"].sort()
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headers.get(name) ?? ""}\n`)
    .join("")
  const params = Array.from(url.searchParams.entries()).sort(([a], [b]) =>
    a.localeCompare(b)
  )
  const canonicalQueryString = params
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
  const canonicalRequest = [
    method,
    url.pathname || "/",
    canonicalQueryString,
    canonicalHeaders,
    signedHeaderNames.join(";"),
    payloadHash,
  ].join("\n")
  const hashedRequest = createHash("sha256")
    .update(canonicalRequest)
    .digest("hex")
  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, hashedRequest].join(
    "\n"
  )
  const kDate = createHmac("sha256", `AWS4${secretKey}`)
    .update(dateStamp)
    .digest()
  const kRegion = createHmac("sha256", kDate).update(region).digest()
  const kService = createHmac("sha256", kRegion).update(service).digest()
  const kSigning = createHmac("sha256", kService)
    .update("aws4_request")
    .digest()
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex")
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaderNames.join(
    ";"
  )}, Signature=${signature}`
  headers.set("Authorization", authorization)
  const requestInit: RequestInit = {
    method,
    headers,
  }
  if (body.length > 0 || (method !== "GET" && method !== "HEAD")) {
    requestInit.body = body
  }
  return new Request(url.toString(), requestInit)
}

describe("router", () => {
  let dataPath: string
  let config: Config

  beforeEach(() => {
    dataPath = mkdtempSync(join(tmpdir(), "bun-s3-router-"))
    config = {
      dataPath,
      port: 0,
      credentials: { [accessKey]: secretKey },
    }
  })

  afterEach(() => {
    rmSync(dataPath, { recursive: true, force: true })
  })

  test("health check skips auth", async () => {
    const res = await callRouter("/health", config)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("OK")
  })

  test("creates buckets and lists them", async () => {
    const createRes = await callRouter("/demo-bucket", config, {
      method: "PUT",
    })
    expect(createRes.status).toBe(200)

    const headRes = await callRouter("/demo-bucket", config, {
      method: "HEAD",
    })
    expect(headRes.status).toBe(200)

    const listRes = await callRouter("/", config)
    expect(listRes.status).toBe(200)
    const body = await listRes.text()
    expect(body).toContain("<Name>demo-bucket</Name>")
  })

  test("bucket versioning endpoints toggle status", async () => {
    await callRouter("/versioned", config, { method: "PUT" })

    const initial = await callRouter("/versioned?versioning", config)
    expect(initial.status).toBe(200)
    const initialXml = await initial.text()
    expect(initialXml).toContain("<Status>Suspended</Status>")

    const enableBody = `<?xml version="1.0"?>\n<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n  <Status>Enabled</Status>\n</VersioningConfiguration>`
    const enableRes = await callRouter("/versioned?versioning", config, {
      method: "PUT",
      body: enableBody,
      headers: { "Content-Type": "application/xml" },
    })
    expect(enableRes.status).toBe(200)

    const enabled = await callRouter("/versioned?versioning", config)
    const enabledXml = await enabled.text()
    expect(enabledXml).toContain("<Status>Enabled</Status>")
  })

  test("versioned PUT, GET, DELETE flow", async () => {
    await callRouter("/objects", config, { method: "PUT" })

    const enableBody = `<?xml version="1.0"?>\n<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">\n  <Status>Enabled</Status>\n</VersioningConfiguration>`
    await callRouter("/objects?versioning", config, {
      method: "PUT",
      body: enableBody,
      headers: { "Content-Type": "application/xml" },
    })

    const putOne = await callRouter("/objects/file.txt", config, {
      method: "PUT",
      body: "one",
      headers: { "Content-Type": "text/plain" },
    })
    expect(putOne.status).toBe(200)
    const versionOne = putOne.headers.get("x-amz-version-id")
    expect(versionOne).not.toBeNull()

    const putTwo = await callRouter("/objects/file.txt", config, {
      method: "PUT",
      body: "two",
      headers: { "Content-Type": "text/plain" },
    })
    expect(putTwo.status).toBe(200)
    const versionTwo = putTwo.headers.get("x-amz-version-id")
    expect(versionTwo).not.toBeNull()
    expect(versionTwo).not.toBe(versionOne)

    const latest = await callRouter("/objects/file.txt", config)
    expect(await latest.text()).toBe("two")
    expect(latest.headers.get("x-amz-version-id")).toBe(versionTwo)

    const historical = await callRouter(
      `/objects/file.txt?versionId=${versionOne}`,
      config
    )
    expect(await historical.text()).toBe("one")

    const deleteCurrent = await callRouter(
      `/objects/file.txt?versionId=${versionTwo}`,
      config,
      { method: "DELETE" }
    )
    expect(deleteCurrent.status).toBe(204)

    const afterDelete = await callRouter("/objects/file.txt", config)
    expect(await afterDelete.text()).toBe("one")
    expect(afterDelete.headers.get("x-amz-version-id")).toBe(versionOne)

    const deleteMarkerRes = await callRouter("/objects/file.txt", config, {
      method: "DELETE",
    })
    expect(deleteMarkerRes.status).toBe(204)
    expect(deleteMarkerRes.headers.get("x-amz-delete-marker")).toBe("true")

    const missing = await callRouter("/objects/file.txt", config)
    expect(missing.status).toBe(404)
  })

  test("multipart upload endpoints orchestrate parts", async () => {
    await callRouter("/multipart", config, { method: "PUT" })

    const initiate = await callRouter("/multipart/object.bin?uploads", config, {
      method: "POST",
    })
    expect(initiate.status).toBe(200)
    const initiateXml = await initiate.text()
    const uploadId = initiateXml.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]
    expect(uploadId).toBeDefined()

    const partRes = await callRouter(
      `/multipart/object.bin?partNumber=1&uploadId=${uploadId}`,
      config,
      {
        method: "PUT",
        body: "chunk",
        headers: { "Content-Type": "application/octet-stream" },
      }
    )
    expect(partRes.status).toBe(200)
    const partEtagHeader = partRes.headers.get("ETag") ?? ""
    const partEtag = partEtagHeader.replace(/"/g, "")

    const listUploads = await callRouter("/multipart?uploads", config)
    const listUploadsXml = await listUploads.text()
    expect(listUploadsXml).toContain(`<UploadId>${uploadId}</UploadId>`)

    const listParts = await callRouter(
      `/multipart/object.bin?uploadId=${uploadId}`,
      config
    )
    const listPartsXml = await listParts.text()
    expect(listPartsXml).toContain("<PartNumber>1</PartNumber>")

    const completeBody = `<?xml version="1.0"?>\n<CompleteMultipartUpload>\n  <Part>\n    <PartNumber>1</PartNumber>\n    <ETag>"${partEtag}"</ETag>\n  </Part>\n</CompleteMultipartUpload>`
    const complete = await callRouter(
      `/multipart/object.bin?uploadId=${uploadId}`,
      config,
      {
        method: "POST",
        body: completeBody,
        headers: { "Content-Type": "application/xml" },
      }
    )
    expect(complete.status).toBe(200)
    const expectedCombined =
      createHash("md5").update(partEtag).digest("hex") + "-1"
    const completeXml = await complete.text()
    expect(completeXml).toContain(`"${expectedCombined}"`)

    const stored = await callRouter("/multipart/object.bin", config)
    expect(await stored.text()).toBe("chunk")

    const uploadsAfter = await callRouter("/multipart?uploads", config)
    expect(await uploadsAfter.text()).not.toContain(uploadId ?? "")

    const partsAfter = await callRouter(
      `/multipart/object.bin?uploadId=${uploadId}`,
      config
    )
    expect(partsAfter.status).toBe(404)
  })

  test("rejects requests with bad signatures", async () => {
    const headers = {
      "x-amz-date": "20240101T000000Z",
      Authorization:
        "AWS4-HMAC-SHA256 Credential=minioadmin/20240101/us-east-1/s3/aws4_request, SignedHeaders=x-amz-date, Signature=deadbeef",
    }
    const badRequest = new Request(makeUrl("/"), { headers })
    const res = await router(badRequest, config)
    expect(res.status).toBe(403)
    const xml = await res.text()
    expect(xml).toContain("SignatureDoesNotMatch")
  })

  test("accepts properly signed requests", async () => {
    const signed = createSignedRequest("/")
    const res = await router(signed, config)
    expect(res.status).toBe(200)
  })
})
