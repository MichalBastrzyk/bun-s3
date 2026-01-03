import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtempSync, rmSync, mkdirSync, existsSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { createHash } from "crypto"
import { Storage } from "../src/storage"

function toArrayBuffer(value: string | Buffer): ArrayBuffer {
  const buf = typeof value === "string" ? Buffer.from(value) : value
  const arrayBuffer = new ArrayBuffer(buf.byteLength)
  new Uint8Array(arrayBuffer).set(buf)
  return arrayBuffer
}

describe("Storage S3 features", () => {
  let dataPath: string
  let storage: Storage
  let config: {
    dataPath: string
    credentials: Record<string, string>
    port: number
  }

  beforeEach(() => {
    dataPath = mkdtempSync(join(tmpdir(), "bun-s3-tests-"))
    mkdirSync(join(dataPath, "buckets"), { recursive: true })
    config = { dataPath, credentials: {}, port: 0 }
    storage = new Storage(config)
  })

  afterEach(() => {
    rmSync(dataPath, { recursive: true, force: true })
  })

  test("creates, lists, and deletes buckets", () => {
    const bucket = "alpha"

    expect(storage.bucketExists(bucket)).toBe(false)

    storage.createBucket(bucket)
    expect(storage.bucketExists(bucket)).toBe(true)
    expect(storage.listBuckets()).toContain(bucket)

    storage.deleteBucket(bucket)
    expect(storage.bucketExists(bucket)).toBe(false)
    expect(storage.listBuckets()).not.toContain(bucket)
  })

  test("stores and retrieves objects when versioning is suspended", async () => {
    const bucket = "objects-suspended"
    const key = "greeting.txt"
    const body = "hello world"

    storage.createBucket(bucket)

    const result = await storage.putObjectVersioned(
      bucket,
      key,
      toArrayBuffer(body),
      "text/plain"
    )

    expect(result.versionId).toBeNull()

    const objects = storage.listObjects(bucket)
    expect(objects.length).toBe(1)
    expect(objects[0].content_type).toBe("text/plain")

    const expectedEtag = createHash("md5")
      .update(Buffer.from(body))
      .digest("hex")

    const retrieved = await storage.getObjectVersioned(bucket, key)
    expect(retrieved).not.toBeNull()
    expect(retrieved?.data.toString()).toBe(body)
    expect(retrieved?.metadata.etag).toBe(expectedEtag)

    const deleted = storage.deleteObjectVersioned(bucket, key)
    expect(deleted.deleted).toBe(true)
    expect(await storage.getObjectVersioned(bucket, key)).toBeNull()
  })

  test("tracks object versions when versioning is enabled", async () => {
    const bucket = "objects-versioned"
    const key = "file.txt"

    storage.createBucket(bucket)
    storage.setBucketVersioning(bucket, "Enabled")

    const firstBody = "first"
    const secondBody = "second"

    const first = await storage.putObjectVersioned(
      bucket,
      key,
      toArrayBuffer(firstBody),
      "text/plain"
    )
    await Bun.sleep(5)
    const second = await storage.putObjectVersioned(
      bucket,
      key,
      toArrayBuffer(secondBody),
      "text/plain"
    )

    expect(first.versionId).not.toBeNull()
    expect(second.versionId).not.toBeNull()
    expect(second.versionId).not.toBe(first.versionId)

    const firstRetrieved = await storage.getObjectVersioned(
      bucket,
      key,
      first.versionId ?? undefined
    )
    expect(firstRetrieved).not.toBeNull()
    expect(firstRetrieved?.data.toString()).toBe(firstBody)

    const latest = await storage.getObjectVersioned(bucket, key)
    expect(latest).not.toBeNull()
    expect(latest?.data.toString()).toBe(secondBody)
    expect(latest?.versionId).toBe(second.versionId ?? undefined)

    const versions = storage.listObjectVersions(bucket)
    expect(versions.length).toBe(2)

    const latestRow = versions.find((v) => v.version_id === second.versionId)
    const firstRow = versions.find((v) => v.version_id === first.versionId)

    expect(latestRow?.is_latest).toBe(1)
    expect(firstRow?.is_latest).toBe(0)
  })

  test("creates delete markers when deleting without versionId", async () => {
    const bucket = "delete-marker"
    const key = "artifact.bin"

    storage.createBucket(bucket)
    storage.setBucketVersioning(bucket, "Enabled")

    await storage.putObjectVersioned(
      bucket,
      key,
      toArrayBuffer("content"),
      "text/plain"
    )

    const deletion = storage.deleteObjectVersioned(bucket, key)
    expect(deletion.deleted).toBe(true)
    expect(deletion.isDeleteMarker).toBe(true)
    expect(typeof deletion.versionId).toBe("string")

    const versions = storage.listObjectVersions(bucket)
    expect(versions.length).toBe(2)

    const marker = versions.find((v) => v.is_delete_marker === 1)
    expect(marker).toBeDefined()
    expect(marker?.is_latest).toBe(1)

    expect(await storage.getObjectVersioned(bucket, key)).toBeNull()
  })

  test("deleting a specific version promotes the previous latest", async () => {
    const bucket = "delete-specific"
    const key = "sample.txt"

    storage.createBucket(bucket)
    storage.setBucketVersioning(bucket, "Enabled")

    const first = await storage.putObjectVersioned(
      bucket,
      key,
      toArrayBuffer("one"),
      "text/plain"
    )
    await Bun.sleep(5)
    const second = await storage.putObjectVersioned(
      bucket,
      key,
      toArrayBuffer("two"),
      "text/plain"
    )

    const secondVersionId = second.versionId
    if (!secondVersionId) {
      throw new Error("expected versionId for second object")
    }

    const deletion = storage.deleteObjectVersioned(bucket, key, secondVersionId)
    expect(deletion.deleted).toBe(true)
    expect(deletion.versionId).toBe(secondVersionId)

    const latest = await storage.getObjectVersioned(bucket, key)
    expect(latest).not.toBeNull()
    expect(latest?.versionId).toBe(first.versionId ?? undefined)
    expect(latest?.data.toString()).toBe("one")

    const versions = storage.listObjectVersions(bucket)
    const firstRow = versions.find((v) => v.version_id === first.versionId)
    expect(firstRow?.is_latest).toBe(1)
  })

  test("completes multipart upload and persists the combined object", async () => {
    const bucket = "multipart-complete"
    const key = "large-object.bin"

    storage.createBucket(bucket)

    const uploadId = storage.initiateMultipartUpload(bucket, key, "text/plain")

    const part1Body = "hello "
    const part2Body = "world"

    const etag1 = await storage.uploadPart(
      bucket,
      key,
      uploadId,
      1,
      toArrayBuffer(part1Body)
    )
    const etag2 = await storage.uploadPart(
      bucket,
      key,
      uploadId,
      2,
      toArrayBuffer(part2Body)
    )

    const inProgress = storage.listMultipartUploads(bucket)
    expect(inProgress.map((u) => u.upload_id)).toContain(uploadId)

    const parts = storage.listParts(bucket, key, uploadId)
    expect(parts).not.toBeNull()
    expect(parts?.parts.map((p: any) => p.part_number)).toEqual([1, 2])

    const finalEtag = await storage.completeMultipartUpload(
      bucket,
      key,
      uploadId,
      [
        { PartNumber: 1, ETag: etag1 },
        { PartNumber: 2, ETag: etag2 },
      ]
    )

    const expectedCombined =
      createHash("md5")
        .update(etag1 + etag2)
        .digest("hex") + "-2"
    expect(finalEtag).toBe(expectedCombined)

    const stored = await storage.getObject(bucket, key)
    expect(stored).not.toBeNull()
    expect(stored?.data.toString()).toBe(part1Body + part2Body)

    expect(storage.listMultipartUploads(bucket).length).toBe(0)
    expect(storage.listParts(bucket, key, uploadId)).toBeNull()
  })

  test("aborting multipart upload removes staged data", async () => {
    const bucket = "multipart-abort"
    const key = "staged-object.bin"

    storage.createBucket(bucket)

    const uploadId = storage.initiateMultipartUpload(bucket, key, "text/plain")
    await storage.uploadPart(bucket, key, uploadId, 1, toArrayBuffer("piece"))

    const aborted = storage.abortMultipartUpload(bucket, key, uploadId)
    expect(aborted).toBe(true)

    expect(storage.listMultipartUploads(bucket).length).toBe(0)
    expect(storage.listParts(bucket, key, uploadId)).toBeNull()
    expect(
      existsSync(join(dataPath, "buckets", bucket, "multipart", uploadId))
    ).toBe(false)
  })
})
