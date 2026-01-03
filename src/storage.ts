import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, rmSync, readdirSync, statSync } from "fs"
import { join, dirname } from "path"
import { createHash } from "crypto"

export class Storage {
  private config: any

  constructor(config: any) {
    this.config = config
  }

  private getBucketPath(bucket: string): string {
    return join(this.config.dataPath, "buckets", bucket)
  }

  private getObjectPath(bucket: string, key: string): string {
    return join(this.getBucketPath(bucket), "objects", key)
  }

  private getDB(bucket: string): Database {
    const dbPath = join(this.getBucketPath(bucket), "metadata.db")
    const db = new Database(dbPath)

    db.run(`
      CREATE TABLE IF NOT EXISTS objects (
        key TEXT PRIMARY KEY,
        size INTEGER,
        etag TEXT,
        last_modified TEXT,
        content_type TEXT
      )
    `)

    db.run(`
      CREATE TABLE IF NOT EXISTS multipart_uploads (
        upload_id TEXT PRIMARY KEY,
        key TEXT,
        initiated TEXT,
        content_type TEXT
      )
    `)

    db.run(`
      CREATE TABLE IF NOT EXISTS multipart_parts (
        upload_id TEXT,
        part_number INTEGER,
        etag TEXT,
        size INTEGER,
        last_modified TEXT,
        PRIMARY KEY (upload_id, part_number)
      )
    `)

    db.run(`
      CREATE TABLE IF NOT EXISTS bucket_versioning (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT DEFAULT 'Suspended',
        CHECK (status IN ('Enabled', 'Suspended'))
      )
    `)

    db.run(`
      CREATE TABLE IF NOT EXISTS object_versions (
        key TEXT,
        version_id TEXT,
        size INTEGER,
        etag TEXT,
        last_modified TEXT,
        content_type TEXT,
        is_latest INTEGER DEFAULT 1,
        is_delete_marker INTEGER DEFAULT 0,
        PRIMARY KEY (key, version_id)
      )
    `)

    return db
  }

  bucketExists(bucket: string): boolean {
    return existsSync(this.getBucketPath(bucket))
  }

  createBucket(bucket: string): void {
    const bucketPath = this.getBucketPath(bucket)
    mkdirSync(bucketPath, { recursive: true })
    mkdirSync(join(bucketPath, "objects"), { recursive: true })
    this.getDB(bucket) // Initialize DB
  }

  deleteBucket(bucket: string): void {
    const bucketPath = this.getBucketPath(bucket)
    if (existsSync(bucketPath)) {
      rmSync(bucketPath, { recursive: true, force: true })
    }
  }

  listBuckets(): string[] {
    const bucketsPath = join(this.config.dataPath, "buckets")
    if (!existsSync(bucketsPath)) {
      return []
    }
    return readdirSync(bucketsPath)
  }

  async putObject(
    bucket: string,
    key: string,
    data: ArrayBuffer,
    contentType: string
  ): Promise<string> {
    const objectPath = this.getObjectPath(bucket, key)
    const dir = dirname(objectPath)

    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }

    await Bun.write(objectPath, data)

    const etag = createHash("md5").update(Buffer.from(data)).digest("hex")
    const size = data.byteLength
    const lastModified = new Date().toISOString()

    const db = this.getDB(bucket)
    db.run(
      "INSERT OR REPLACE INTO objects (key, size, etag, last_modified, content_type) VALUES (?, ?, ?, ?, ?)",
      [key, size, etag, lastModified, contentType]
    )
    db.close()

    return etag
  }

  async getObject(
    bucket: string,
    key: string
  ): Promise<{ data: Buffer; metadata: any } | null> {
    const objectPath = this.getObjectPath(bucket, key)

    if (!existsSync(objectPath)) {
      return null
    }

    const data = await Bun.file(objectPath).arrayBuffer()

    const db = this.getDB(bucket)
    const metadata = db.query("SELECT * FROM objects WHERE key = ?").get(key)
    db.close()

    return { data: Buffer.from(data), metadata }
  }

  deleteObject(bucket: string, key: string): boolean {
    const objectPath = this.getObjectPath(bucket, key)

    if (!existsSync(objectPath)) {
      return false
    }

    rmSync(objectPath, { force: true })

    const db = this.getDB(bucket)
    db.run("DELETE FROM objects WHERE key = ?", [key])
    db.close()

    return true
  }

  listObjects(bucket: string, prefix?: string, maxKeys: number = 1000): any[] {
    const db = this.getDB(bucket)

    let query = "SELECT * FROM objects"
    const params: any[] = []

    if (prefix) {
      query += " WHERE key LIKE ?"
      params.push(`${prefix}%`)
    }

    query += " LIMIT ?"
    params.push(maxKeys)

    const results = db.query(query).all(...params)
    db.close()

    return results
  }

  // Versioning operations

  private generateVersionId(): string {
    return createHash("sha256")
      .update(`${Date.now()}:${Math.random()}`)
      .digest("hex")
  }

  private getVersionPath(
    bucket: string,
    key: string,
    versionId: string
  ): string {
    return join(this.getBucketPath(bucket), "versions", key, versionId)
  }

  setBucketVersioning(bucket: string, status: "Enabled" | "Suspended"): void {
    const db = this.getDB(bucket)
    db.run(
      "INSERT OR REPLACE INTO bucket_versioning (id, status) VALUES (1, ?)",
      [status]
    )
    db.close()
  }

  getBucketVersioning(bucket: string): string {
    const db = this.getDB(bucket)
    const result = db
      .query("SELECT status FROM bucket_versioning WHERE id = 1")
      .get() as any
    db.close()
    return result?.status || "Suspended"
  }

  async putObjectVersioned(
    bucket: string,
    key: string,
    data: ArrayBuffer,
    contentType: string
  ): Promise<{ etag: string; versionId: string | null }> {
    const versioningStatus = this.getBucketVersioning(bucket)

    if (versioningStatus === "Suspended") {
      // No versioning - use regular putObject
      const etag = await this.putObject(bucket, key, data, contentType)
      return { etag, versionId: null }
    }

    // Versioning enabled
    const versionId = this.generateVersionId()
    const versionPath = this.getVersionPath(bucket, key, versionId)
    const dir = dirname(versionPath)

    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }

    await Bun.write(versionPath, data)

    const etag = createHash("md5").update(Buffer.from(data)).digest("hex")
    const size = data.byteLength
    const lastModified = new Date().toISOString()

    const db = this.getDB(bucket)

    // Mark all previous versions as not latest
    db.run("UPDATE object_versions SET is_latest = 0 WHERE key = ?", [key])

    // Insert new version
    db.run(
      "INSERT INTO object_versions (key, version_id, size, etag, last_modified, content_type, is_latest, is_delete_marker) VALUES (?, ?, ?, ?, ?, ?, 1, 0)",
      [key, versionId, size, etag, lastModified, contentType]
    )

    // Update objects table for compatibility
    db.run(
      "INSERT OR REPLACE INTO objects (key, size, etag, last_modified, content_type) VALUES (?, ?, ?, ?, ?)",
      [key, size, etag, lastModified, contentType]
    )

    db.close()

    return { etag, versionId }
  }

  async getObjectVersioned(
    bucket: string,
    key: string,
    versionId?: string
  ): Promise<{ data: Buffer; metadata: any; versionId?: string } | null> {
    const db = this.getDB(bucket)
    const versioningStatus = this.getBucketVersioning(bucket)

    if (versioningStatus === "Suspended" && !versionId) {
      // No versioning - use regular getObject
      db.close()
      return this.getObject(bucket, key)
    }

    let metadata: any
    if (versionId) {
      // Get specific version
      metadata = db
        .query("SELECT * FROM object_versions WHERE key = ? AND version_id = ?")
        .get(key, versionId)
    } else {
      // Get latest version
      metadata = db
        .query("SELECT * FROM object_versions WHERE key = ? AND is_latest = 1")
        .get(key)
    }

    db.close()

    if (!metadata) {
      return null
    }

    // Check if it's a delete marker
    if (metadata.is_delete_marker) {
      return null
    }

    const versionPath = this.getVersionPath(bucket, key, metadata.version_id)
    if (!existsSync(versionPath)) {
      return null
    }

    const data = await Bun.file(versionPath).arrayBuffer()
    return {
      data: Buffer.from(data),
      metadata,
      versionId: metadata.version_id,
    }
  }

  deleteObjectVersioned(
    bucket: string,
    key: string,
    versionId?: string
  ): { deleted: boolean; versionId?: string; isDeleteMarker?: boolean } {
    const db = this.getDB(bucket)
    const versioningStatus = this.getBucketVersioning(bucket)

    if (versioningStatus === "Suspended" && !versionId) {
      // No versioning - use regular delete
      db.close()
      const deleted = this.deleteObject(bucket, key)
      return { deleted }
    }

    if (versionId) {
      // Delete specific version
      const metadata = db
        .query("SELECT * FROM object_versions WHERE key = ? AND version_id = ?")
        .get(key, versionId) as any

      if (!metadata) {
        db.close()
        return { deleted: false }
      }

      // Delete from database
      db.run("DELETE FROM object_versions WHERE key = ? AND version_id = ?", [
        key,
        versionId,
      ])

      // If this was the latest, update the new latest
      if (metadata.is_latest) {
        const newLatest = db
          .query(
            "SELECT * FROM object_versions WHERE key = ? ORDER BY last_modified DESC LIMIT 1"
          )
          .get(key) as any

        if (newLatest) {
          db.run(
            "UPDATE object_versions SET is_latest = 1 WHERE key = ? AND version_id = ?",
            [key, newLatest.version_id]
          )

          // Update objects table
          db.run(
            "INSERT OR REPLACE INTO objects (key, size, etag, last_modified, content_type) VALUES (?, ?, ?, ?, ?)",
            [
              key,
              newLatest.size,
              newLatest.etag,
              newLatest.last_modified,
              newLatest.content_type,
            ]
          )
        } else {
          // No more versions, remove from objects table
          db.run("DELETE FROM objects WHERE key = ?", [key])
        }
      }

      db.close()

      // Delete physical file
      const versionPath = this.getVersionPath(bucket, key, versionId)
      if (existsSync(versionPath)) {
        rmSync(versionPath, { force: true })
      }

      return { deleted: true, versionId }
    } else {
      // Create delete marker
      const deleteMarkerId = this.generateVersionId()
      const lastModified = new Date().toISOString()

      // Mark all previous versions as not latest
      db.run("UPDATE object_versions SET is_latest = 0 WHERE key = ?", [key])

      // Insert delete marker
      db.run(
        "INSERT INTO object_versions (key, version_id, size, etag, last_modified, content_type, is_latest, is_delete_marker) VALUES (?, ?, 0, '', ?, '', 1, 1)",
        [key, deleteMarkerId, lastModified]
      )

      // Remove from objects table (object appears deleted)
      db.run("DELETE FROM objects WHERE key = ?", [key])

      db.close()

      return { deleted: true, versionId: deleteMarkerId, isDeleteMarker: true }
    }
  }

  listObjectVersions(
    bucket: string,
    prefix?: string,
    maxKeys: number = 1000
  ): any[] {
    const db = this.getDB(bucket)

    let query = "SELECT * FROM object_versions"
    const params: any[] = []

    if (prefix) {
      query += " WHERE key LIKE ?"
      params.push(`${prefix}%`)
    }

    query += " ORDER BY key, last_modified DESC LIMIT ?"
    params.push(maxKeys)

    const results = db.query(query).all(...params)
    db.close()

    return results
  }

  // Multipart upload operations

  private getMultipartPath(bucket: string, uploadId: string): string {
    return join(this.getBucketPath(bucket), "multipart", uploadId)
  }

  private getPartPath(
    bucket: string,
    uploadId: string,
    partNumber: number
  ): string {
    return join(this.getMultipartPath(bucket, uploadId), `part-${partNumber}`)
  }

  initiateMultipartUpload(
    bucket: string,
    key: string,
    contentType: string
  ): string {
    const uploadId = createHash("sha256")
      .update(`${bucket}:${key}:${Date.now()}:${Math.random()}`)
      .digest("hex")

    const multipartPath = this.getMultipartPath(bucket, uploadId)
    mkdirSync(multipartPath, { recursive: true })

    const db = this.getDB(bucket)
    db.run(
      "INSERT INTO multipart_uploads (upload_id, key, initiated, content_type) VALUES (?, ?, ?, ?)",
      [uploadId, key, new Date().toISOString(), contentType]
    )
    db.close()

    return uploadId
  }

  async uploadPart(
    bucket: string,
    key: string,
    uploadId: string,
    partNumber: number,
    data: ArrayBuffer
  ): Promise<string> {
    // Verify upload exists
    const db = this.getDB(bucket)
    const upload = db
      .query("SELECT * FROM multipart_uploads WHERE upload_id = ? AND key = ?")
      .get(uploadId, key)

    if (!upload) {
      db.close()
      throw new Error("NoSuchUpload")
    }

    const partPath = this.getPartPath(bucket, uploadId, partNumber)
    const dir = dirname(partPath)

    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }

    await Bun.write(partPath, data)

    const etag = createHash("md5").update(Buffer.from(data)).digest("hex")
    const size = data.byteLength
    const lastModified = new Date().toISOString()

    db.run(
      "INSERT OR REPLACE INTO multipart_parts (upload_id, part_number, etag, size, last_modified) VALUES (?, ?, ?, ?, ?)",
      [uploadId, partNumber, etag, size, lastModified]
    )
    db.close()

    return etag
  }

  async completeMultipartUpload(
    bucket: string,
    key: string,
    uploadId: string,
    parts: Array<{ PartNumber: number; ETag: string }>
  ): Promise<string> {
    const db = this.getDB(bucket)

    // Verify upload exists
    const upload = db
      .query("SELECT * FROM multipart_uploads WHERE upload_id = ? AND key = ?")
      .get(uploadId, key)

    if (!upload) {
      db.close()
      throw new Error("NoSuchUpload")
    }

    // Verify all parts exist and ETags match
    const dbParts = db
      .query(
        "SELECT * FROM multipart_parts WHERE upload_id = ? ORDER BY part_number"
      )
      .all(uploadId)

    if (dbParts.length !== parts.length) {
      db.close()
      throw new Error("InvalidPart")
    }

    for (let i = 0; i < parts.length; i++) {
      const requestedPart = parts[i]
      if (!requestedPart) continue

      const dbPart: any = dbParts.find(
        (p: any) => p.part_number === requestedPart.PartNumber
      )

      if (!dbPart || dbPart.etag !== requestedPart.ETag.replace(/"/g, "")) {
        db.close()
        throw new Error("InvalidPart")
      }
    }

    // Combine all parts into final object
    const objectPath = this.getObjectPath(bucket, key)
    const dir = dirname(objectPath)

    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }

    // Create file and concatenate parts
    const file = Bun.file(objectPath)
    const writer = file.writer()

    let totalSize = 0
    const hash = createHash("md5")
    const partETags: string[] = []

    for (const part of parts.sort((a, b) => a.PartNumber - b.PartNumber)) {
      const partPath = this.getPartPath(bucket, uploadId, part.PartNumber)
      const partData = await Bun.file(partPath).arrayBuffer()
      writer.write(Buffer.from(partData))
      totalSize += partData.byteLength
      partETags.push(part.ETag.replace(/"/g, ""))
    }

    await writer.end()

    // Calculate ETag for multipart upload (different from single part)
    // ETag = MD5(concatenated MD5s of parts) + "-" + number of parts
    const combinedHash = createHash("md5")
      .update(partETags.join(""))
      .digest("hex")
    const etag = `${combinedHash}-${parts.length}`

    const lastModified = new Date().toISOString()
    const contentType = (upload as any).content_type

    // Store object metadata
    db.run(
      "INSERT OR REPLACE INTO objects (key, size, etag, last_modified, content_type) VALUES (?, ?, ?, ?, ?)",
      [key, totalSize, etag, lastModified, contentType]
    )

    // Clean up multipart data
    db.run("DELETE FROM multipart_parts WHERE upload_id = ?", [uploadId])
    db.run("DELETE FROM multipart_uploads WHERE upload_id = ?", [uploadId])
    db.close()

    // Clean up multipart directory
    const multipartPath = this.getMultipartPath(bucket, uploadId)
    if (existsSync(multipartPath)) {
      rmSync(multipartPath, { recursive: true, force: true })
    }

    return etag
  }

  abortMultipartUpload(bucket: string, key: string, uploadId: string): boolean {
    const db = this.getDB(bucket)

    const upload = db
      .query("SELECT * FROM multipart_uploads WHERE upload_id = ? AND key = ?")
      .get(uploadId, key)

    if (!upload) {
      db.close()
      return false
    }

    db.run("DELETE FROM multipart_parts WHERE upload_id = ?", [uploadId])
    db.run("DELETE FROM multipart_uploads WHERE upload_id = ?", [uploadId])
    db.close()

    // Clean up multipart directory
    const multipartPath = this.getMultipartPath(bucket, uploadId)
    if (existsSync(multipartPath)) {
      rmSync(multipartPath, { recursive: true, force: true })
    }

    return true
  }

  listParts(bucket: string, key: string, uploadId: string): any {
    const db = this.getDB(bucket)

    const upload = db
      .query("SELECT * FROM multipart_uploads WHERE upload_id = ? AND key = ?")
      .get(uploadId, key)

    if (!upload) {
      db.close()
      return null
    }

    const parts = db
      .query(
        "SELECT * FROM multipart_parts WHERE upload_id = ? ORDER BY part_number"
      )
      .all(uploadId)

    db.close()

    return {
      upload,
      parts,
    }
  }

  listMultipartUploads(bucket: string, prefix?: string): any[] {
    const db = this.getDB(bucket)

    let query = "SELECT * FROM multipart_uploads"
    const params: any[] = []

    if (prefix) {
      query += " WHERE key LIKE ?"
      params.push(`${prefix}%`)
    }

    query += " ORDER BY initiated DESC"

    const results = db.query(query).all(...params)
    db.close()

    return results
  }
}
