import { Storage } from "./storage"
import { verifySignature } from "./auth"
import {
  listBucketsXML,
  listObjectsXML,
  errorXML,
  initiateMultipartUploadXML,
  completeMultipartUploadXML,
  listPartsXML,
  listMultipartUploadsXML,
  bucketVersioningXML,
  listObjectVersionsXML,
} from "./xml"

// Helper function to parse CompleteMultipartUpload XML
function parseCompleteMultipartUploadXML(
  xml: string
): Array<{ PartNumber: number; ETag: string }> {
  const parts: Array<{ PartNumber: number; ETag: string }> = []
  const partMatches = xml.matchAll(
    /<Part>[\s\S]*?<PartNumber>(\d+)<\/PartNumber>[\s\S]*?<ETag>(.*?)<\/ETag>[\s\S]*?<\/Part>/g
  )

  for (const match of partMatches) {
    parts.push({
      PartNumber: parseInt(match[1] || "0"),
      ETag: match[2] || "",
    })
  }

  return parts
}

export async function router(req: Request, config: any): Promise<Response> {
  // Skip auth for health checks
  const url = new URL(req.url)
  if (url.pathname === "/health") {
    return new Response("OK")
  }

  // Verify AWS Signature V4
  const isAuthorized = await verifySignature(req, config)
  if (!isAuthorized && req.headers.get("Authorization")) {
    return new Response(
      errorXML(
        "SignatureDoesNotMatch",
        "The request signature we calculated does not match"
      ),
      {
        status: 403,
        headers: { "Content-Type": "application/xml" },
      }
    )
  }

  const storage = new Storage(config)
  const pathParts = url.pathname.split("/").filter((p) => p)

  // List all buckets: GET /
  if (pathParts.length === 0 && req.method === "GET") {
    const buckets = storage.listBuckets()
    return new Response(listBucketsXML(buckets), {
      headers: { "Content-Type": "application/xml" },
    })
  }

  const bucket = pathParts[0]
  const key = pathParts.slice(1).join("/")

  // Early return if no bucket specified
  if (!bucket) {
    return new Response(
      errorXML("InvalidBucketName", "The specified bucket is not valid"),
      {
        status: 400,
        headers: { "Content-Type": "application/xml" },
      }
    )
  }

  // Bucket operations
  if (!key) {
    // Set bucket versioning: PUT /bucket?versioning
    if (req.method === "PUT") {
      const versioningParam = url.searchParams.get("versioning")
      if (versioningParam !== null) {
        const body = await req.text()
        // Parse XML to get status
        const statusMatch = body.match(/<Status>(Enabled|Suspended)<\/Status>/)
        if (!statusMatch) {
          return new Response(
            errorXML(
              "MalformedXML",
              "The XML you provided was not well-formed"
            ),
            {
              status: 400,
              headers: { "Content-Type": "application/xml" },
            }
          )
        }
        const status = statusMatch[1] as "Enabled" | "Suspended"
        storage.setBucketVersioning(bucket, status)
        return new Response("", { status: 200 })
      }

      // Create bucket: PUT /bucket (no query params)
      if (storage.bucketExists(bucket)) {
        return new Response(
          errorXML(
            "BucketAlreadyExists",
            "The requested bucket name already exists"
          ),
          {
            status: 409,
            headers: { "Content-Type": "application/xml" },
          }
        )
      }
      storage.createBucket(bucket)
      return new Response("", { status: 200 })
    }

    // Delete bucket: DELETE /bucket
    if (req.method === "DELETE") {
      if (!storage.bucketExists(bucket)) {
        return new Response(
          errorXML("NoSuchBucket", "The specified bucket does not exist"),
          {
            status: 404,
            headers: { "Content-Type": "application/xml" },
          }
        )
      }
      storage.deleteBucket(bucket)
      return new Response("", { status: 204 })
    }

    // List objects or multipart uploads: GET /bucket
    if (req.method === "GET") {
      if (!storage.bucketExists(bucket)) {
        return new Response(
          errorXML("NoSuchBucket", "The specified bucket does not exist"),
          {
            status: 404,
            headers: { "Content-Type": "application/xml" },
          }
        )
      }

      // Get bucket versioning: GET /bucket?versioning
      const versioningParam = url.searchParams.get("versioning")
      if (versioningParam !== null) {
        const status = storage.getBucketVersioning(bucket)
        return new Response(bucketVersioningXML(status), {
          headers: { "Content-Type": "application/xml" },
        })
      }

      // List object versions: GET /bucket?versions
      const versionsParam = url.searchParams.get("versions")
      if (versionsParam !== null) {
        const prefix = url.searchParams.get("prefix") || undefined
        const versions = storage.listObjectVersions(bucket, prefix)
        return new Response(listObjectVersionsXML(bucket, versions, prefix), {
          headers: { "Content-Type": "application/xml" },
        })
      }

      // List multipart uploads: GET /bucket?uploads
      const uploads = url.searchParams.get("uploads")
      if (uploads !== null) {
        const prefix = url.searchParams.get("prefix") || undefined
        const multipartUploads = storage.listMultipartUploads(bucket, prefix)
        return new Response(
          listMultipartUploadsXML(bucket, multipartUploads, prefix),
          {
            headers: { "Content-Type": "application/xml" },
          }
        )
      }

      // List objects: GET /bucket
      const prefix = url.searchParams.get("prefix") || undefined
      const objects = storage.listObjects(bucket, prefix)
      return new Response(listObjectsXML(bucket, objects, prefix), {
        headers: { "Content-Type": "application/xml" },
      })
    }

    // Check bucket exists: HEAD /bucket
    if (req.method === "HEAD") {
      if (!storage.bucketExists(bucket)) {
        return new Response("", { status: 404 })
      }
      return new Response("", { status: 200 })
    }
  }

  // Object operations
  if (key) {
    if (!storage.bucketExists(bucket)) {
      return new Response(
        errorXML("NoSuchBucket", "The specified bucket does not exist"),
        {
          status: 404,
          headers: { "Content-Type": "application/xml" },
        }
      )
    }

    // Multipart upload operations - check query parameters
    const uploadId = url.searchParams.get("uploadId")
    const partNumber = url.searchParams.get("partNumber")
    const uploads = url.searchParams.get("uploads")

    // Initiate multipart upload: POST /bucket/key?uploads
    if (req.method === "POST" && uploads !== null) {
      const contentType =
        req.headers.get("Content-Type") || "application/octet-stream"
      const newUploadId = storage.initiateMultipartUpload(
        bucket,
        key,
        contentType
      )
      return new Response(
        initiateMultipartUploadXML(bucket, key, newUploadId),
        {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        }
      )
    }

    // Upload part: PUT /bucket/key?partNumber=X&uploadId=Y
    if (req.method === "PUT" && uploadId && partNumber) {
      try {
        const data = await req.arrayBuffer()
        const etag = await storage.uploadPart(
          bucket,
          key,
          uploadId,
          parseInt(partNumber),
          data
        )
        return new Response("", {
          status: 200,
          headers: { ETag: `"${etag}"` },
        })
      } catch (error: any) {
        if (error.message === "NoSuchUpload") {
          return new Response(
            errorXML("NoSuchUpload", "The specified upload does not exist"),
            {
              status: 404,
              headers: { "Content-Type": "application/xml" },
            }
          )
        }
        throw error
      }
    }

    // Complete multipart upload: POST /bucket/key?uploadId=Y
    if (req.method === "POST" && uploadId && !uploads) {
      try {
        const body = await req.text()
        // Parse XML to extract parts
        const parts = parseCompleteMultipartUploadXML(body)
        const etag = await storage.completeMultipartUpload(
          bucket,
          key,
          uploadId,
          parts
        )
        const location = `http://${req.headers.get("host")}/${bucket}/${key}`
        return new Response(
          completeMultipartUploadXML(bucket, key, etag, location),
          {
            status: 200,
            headers: { "Content-Type": "application/xml" },
          }
        )
      } catch (error: any) {
        if (error.message === "NoSuchUpload") {
          return new Response(
            errorXML("NoSuchUpload", "The specified upload does not exist"),
            {
              status: 404,
              headers: { "Content-Type": "application/xml" },
            }
          )
        }
        if (error.message === "InvalidPart") {
          return new Response(
            errorXML(
              "InvalidPart",
              "One or more of the specified parts could not be found"
            ),
            {
              status: 400,
              headers: { "Content-Type": "application/xml" },
            }
          )
        }
        throw error
      }
    }

    // Abort multipart upload: DELETE /bucket/key?uploadId=Y
    if (req.method === "DELETE" && uploadId) {
      const aborted = storage.abortMultipartUpload(bucket, key, uploadId)
      if (!aborted) {
        return new Response(
          errorXML("NoSuchUpload", "The specified upload does not exist"),
          {
            status: 404,
            headers: { "Content-Type": "application/xml" },
          }
        )
      }
      return new Response("", { status: 204 })
    }

    // List parts: GET /bucket/key?uploadId=Y
    if (req.method === "GET" && uploadId) {
      const result = storage.listParts(bucket, key, uploadId)
      if (!result) {
        return new Response(
          errorXML("NoSuchUpload", "The specified upload does not exist"),
          {
            status: 404,
            headers: { "Content-Type": "application/xml" },
          }
        )
      }
      return new Response(listPartsXML(bucket, key, uploadId, result.parts), {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      })
    }

    // Put object: PUT /bucket/key
    if (req.method === "PUT") {
      const data = await req.arrayBuffer()
      const contentType =
        req.headers.get("Content-Type") || "application/octet-stream"
      const result = await storage.putObjectVersioned(
        bucket,
        key,
        data,
        contentType
      )
      const headers: Record<string, string> = { ETag: `"${result.etag}"` }
      if (result.versionId) {
        headers["x-amz-version-id"] = result.versionId
      }
      return new Response("", {
        status: 200,
        headers,
      })
    }

    // Get object: GET /bucket/key
    if (req.method === "GET") {
      const versionId = url.searchParams.get("versionId") || undefined
      const result = await storage.getObjectVersioned(bucket, key, versionId)
      if (!result) {
        return new Response(
          errorXML("NoSuchKey", "The specified key does not exist"),
          {
            status: 404,
            headers: { "Content-Type": "application/xml" },
          }
        )
      }
      const headers: Record<string, string> = {
        "Content-Type": result.metadata.content_type,
        ETag: `"${result.metadata.etag}"`,
        "Last-Modified": new Date(result.metadata.last_modified).toUTCString(),
        "Content-Length": result.metadata.size.toString(),
      }
      if (result.versionId) {
        headers["x-amz-version-id"] = result.versionId
      }
      return new Response(result.data, { headers })
    }

    // Delete object: DELETE /bucket/key
    if (req.method === "DELETE") {
      const versionId = url.searchParams.get("versionId") || undefined
      const result = storage.deleteObjectVersioned(bucket, key, versionId)
      if (!result.deleted) {
        return new Response(
          errorXML("NoSuchKey", "The specified key does not exist"),
          {
            status: 404,
            headers: { "Content-Type": "application/xml" },
          }
        )
      }
      const headers: Record<string, string> = {}
      if (result.versionId) {
        headers["x-amz-version-id"] = result.versionId
      }
      if (result.isDeleteMarker) {
        headers["x-amz-delete-marker"] = "true"
      }
      return new Response("", { status: 204, headers })
    }

    // Head object: HEAD /bucket/key
    if (req.method === "HEAD") {
      const versionId = url.searchParams.get("versionId") || undefined
      const result = await storage.getObjectVersioned(bucket, key, versionId)
      if (!result) {
        return new Response("", { status: 404 })
      }
      const headers: Record<string, string> = {
        "Content-Type": result.metadata.content_type,
        ETag: `"${result.metadata.etag}"`,
        "Last-Modified": new Date(result.metadata.last_modified).toUTCString(),
        "Content-Length": result.metadata.size.toString(),
      }
      if (result.versionId) {
        headers["x-amz-version-id"] = result.versionId
      }
      return new Response("", { headers })
    }
  }

  return new Response(
    errorXML("MethodNotAllowed", "The specified method is not allowed"),
    {
      status: 405,
      headers: { "Content-Type": "application/xml" },
    }
  )
}
