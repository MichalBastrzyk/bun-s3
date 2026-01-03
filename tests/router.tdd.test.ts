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

function createPresignedUrl(
  path: string,
  method: string,
  expiresSeconds: number = 60,
  payloadHash: string = "UNSIGNED-PAYLOAD"
): string {
  const url = new URL(makeUrl(path))
  const amzDate = "20240101T000000Z"
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256")
  url.searchParams.set("X-Amz-Credential", `${accessKey}/${scope}`)
  url.searchParams.set("X-Amz-Date", amzDate)
  url.searchParams.set("X-Amz-Expires", expiresSeconds.toString())
  url.searchParams.set("X-Amz-SignedHeaders", "host")
  url.searchParams.set("X-Amz-Content-Sha256", payloadHash)
  const canonicalQuery = Array.from(url.searchParams.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname,
    canonicalQuery,
    `host:${baseHost}\n`,
    "host",
    payloadHash,
  ].join("\n")
  const hashedRequest = createHash("sha256")
    .update(canonicalRequest)
    .digest("hex")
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
  url.searchParams.set("X-Amz-Signature", signature)
  return url.toString()
}

describe("router TDD specs", () => {
  let dataPath: string
  let config: Config

  beforeEach(() => {
    dataPath = mkdtempSync(join(tmpdir(), "bun-s3-router-tdd-"))
    config = {
      dataPath,
      port: 0,
      credentials: { [accessKey]: secretKey },
    }
  })

  afterEach(() => {
    rmSync(dataPath, { recursive: true, force: true })
  })

  test("multipart upload handles multi-megabyte payloads", async () => {
    await callRouter("/large", config, { method: "PUT" })

    const initiate = await callRouter("/large/object.bin?uploads", config, {
      method: "POST",
    })
    const initXml = await initiate.text()
    const uploadId = initXml.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]
    expect(uploadId).toBeDefined()

    const oneMiB = 1024 * 1024
    const chunks = ["A", "B", "C"].map((char) => char.repeat(oneMiB))

    for (let index = 0; index < chunks.length; index++) {
      const partNumber = index + 1
      const partRes = await callRouter(
        `/large/object.bin?partNumber=${partNumber}&uploadId=${uploadId}`,
        config,
        {
          method: "PUT",
          body: chunks[index],
          headers: { "Content-Type": "application/octet-stream" },
        }
      )
      expect(partRes.status).toBe(200)
    }

    const partsXml = chunks
      .map((chunk, idx) => {
        const etag = createHash("md5").update(chunk).digest("hex")
        return `  <Part><PartNumber>${
          idx + 1
        }</PartNumber><ETag>"${etag}"</ETag></Part>`
      })
      .join("\n")
    const completeBody = `<?xml version="1.0"?>\n<CompleteMultipartUpload>\n${partsXml}\n</CompleteMultipartUpload>`

    const complete = await callRouter(
      `/large/object.bin?uploadId=${uploadId}`,
      config,
      {
        method: "POST",
        body: completeBody,
        headers: { "Content-Type": "application/xml" },
      }
    )
    expect(complete.status).toBe(200)

    const final = await callRouter("/large/object.bin", config)
    const body = await final.text()
    expect(body.length).toBe(oneMiB * chunks.length)
  })

  test("range requests return partial content", async () => {
    await callRouter("/movies", config, { method: "PUT" })
    await callRouter("/movies/clip.mp4", config, {
      method: "PUT",
      body: "abcdefghij",
      headers: { "Content-Type": "application/octet-stream" },
    })

    const ranged = await callRouter("/movies/clip.mp4", config, {
      headers: { Range: "bytes=2-5" },
    })

    expect(ranged.status).toBe(206)
    expect(ranged.headers.get("Content-Range")).toBe("bytes 2-5/10")
    expect(await ranged.text()).toBe("cdef")
  })

  test("CopyObject duplicates existing objects", async () => {
    await callRouter("/copy", config, { method: "PUT" })
    await callRouter("/copy/source.txt", config, {
      method: "PUT",
      body: "source-body",
      headers: { "Content-Type": "text/plain" },
    })

    const copyRes = await callRouter("/copy/destination.txt", config, {
      method: "PUT",
      headers: { "x-amz-copy-source": "/copy/source.txt" },
    })
    expect(copyRes.status).toBe(200)

    const dest = await callRouter("/copy/destination.txt", config)
    expect(await dest.text()).toBe("source-body")
  })

  test("batch delete removes multiple objects", async () => {
    await callRouter("/bulk", config, { method: "PUT" })
    const keys = ["a.txt", "b.txt", "c.txt"]
    for (const key of keys) {
      await callRouter(`/bulk/${key}`, config, {
        method: "PUT",
        body: key,
        headers: { "Content-Type": "text/plain" },
      })
    }

    const deleteBody = `<?xml version="1.0"?>\n<Delete>\n${keys
      .map((key) => `  <Object><Key>${key}</Key></Object>`)
      .join("\n")}\n</Delete>`
    const deleteRes = await callRouter("/bulk?delete", config, {
      method: "POST",
      body: deleteBody,
      headers: { "Content-Type": "application/xml" },
    })
    expect(deleteRes.status).toBe(200)
    const deleteXml = await deleteRes.text()
    for (const key of keys) {
      expect(deleteXml).toContain(`<Key>${key}</Key>`)
      const exists = await callRouter(`/bulk/${key}`, config)
      expect(exists.status).toBe(404)
    }
  })

  test("lists objects with pagination markers", async () => {
    await callRouter("/paginated", config, { method: "PUT" })
    const objects = Array.from({ length: 12 }, (_, idx) => `obj-${idx}`)
    for (const key of objects) {
      await callRouter(`/paginated/${key}`, config, {
        method: "PUT",
        body: key,
        headers: { "Content-Type": "text/plain" },
      })
    }

    const firstPage = await callRouter("/paginated?max-keys=5", config)
    const firstXml = await firstPage.text()
    expect(firstXml).toContain("<IsTruncated>true</IsTruncated>")
    expect(firstXml).toContain("<NextMarker>obj-4</NextMarker>")

    const secondPage = await callRouter(
      "/paginated?max-keys=5&marker=obj-4",
      config
    )
    const secondXml = await secondPage.text()
    expect(secondXml).toContain("<Contents>")
    expect(secondXml).toContain("obj-5")
  })

  test("delimiter support yields common prefixes", async () => {
    await callRouter("/hierarchy", config, { method: "PUT" })
    const keys = [
      "photos/2024/january.jpg",
      "photos/2024/february.jpg",
      "docs/readme.txt",
    ]
    for (const key of keys) {
      await callRouter(`/hierarchy/${key}`, config, {
        method: "PUT",
        body: key,
        headers: { "Content-Type": "text/plain" },
      })
    }

    const res = await callRouter("/hierarchy?delimiter=/", config)
    const xml = await res.text()
    expect(xml).toContain("<CommonPrefixes>")
    expect(xml).toContain("<Prefix>photos/</Prefix>")
    expect(xml).toContain("<Prefix>docs/</Prefix>")
  })

  test("presigned URLs require valid signatures", async () => {
    await callRouter("/presigned", config, { method: "PUT" })
    await callRouter("/presigned/file.txt", config, {
      method: "PUT",
      body: "document",
      headers: { "Content-Type": "text/plain" },
    })

    const validUrl = createPresignedUrl("/presigned/file.txt", "GET")
    const validRes = await router(new Request(validUrl), config)
    expect(validRes.status).toBe(200)

    const invalidUrl = new URL(validUrl)
    invalidUrl.searchParams.set("X-Amz-Signature", "deadbeef")
    const invalidRes = await router(new Request(invalidUrl.toString()), config)
    expect(invalidRes.status).toBe(403)
  })

  test("stores and returns custom metadata", async () => {
    await callRouter("/metadata", config, { method: "PUT" })

    const signedPut = createSignedRequest("/metadata/report.txt", {
      method: "PUT",
      body: "payload",
      headers: {
        "Content-Type": "text/plain",
        "x-amz-meta-color": "blue",
        "x-amz-meta-owner": "qa-team",
      },
    })
    const putRes = await router(signedPut, config)
    expect(putRes.status).toBe(200)

    const getRes = await callRouter("/metadata/report.txt", config)
    expect(getRes.headers.get("x-amz-meta-color")).toBe("blue")
    expect(getRes.headers.get("x-amz-meta-owner")).toBe("qa-team")
  })

  test("responds to CORS preflight", async () => {
    await callRouter("/cors", config, { method: "PUT" })

    const preflight = await callRouter("/cors/resource.txt", config, {
      method: "OPTIONS",
      headers: {
        Origin: "https://example.com",
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "x-amz-meta-custom",
      },
    })

    expect(preflight.status).toBe(200)
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://example.com"
    )
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain(
      "PUT"
    )
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
      "x-amz-meta-custom"
    )
  })
})
