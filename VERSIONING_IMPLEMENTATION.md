# Object Versioning Implementation

## Overview
Complete S3-compatible object versioning functionality has been implemented for the bun-s3 server.

## Features Implemented

### 1. Storage Layer (storage.ts)

**Database Schema**: Added two new SQLite tables:
- `bucket_versioning`: Tracks versioning status per bucket (Enabled/Suspended)
- `object_versions`: Stores all versions of objects including delete markers

**Methods Added**:
- `setBucketVersioning()` - Enable or suspend versioning on a bucket
- `getBucketVersioning()` - Get current versioning status
- `putObjectVersioned()` - Upload object with versioning support
- `getObjectVersioned()` - Retrieve specific version or latest version
- `deleteObjectVersioned()` - Delete specific version or create delete marker
- `listObjectVersions()` - List all versions of all objects in a bucket

**Version ID Generation**:
- Uses SHA-256 hash of timestamp + random value
- Ensures uniqueness across all versions

### 2. XML Response Builders (xml.ts)

- `bucketVersioningXML()` - Response for GET/PUT bucket versioning
- `listObjectVersionsXML()` - Response for listing object versions
  - Supports both `<Version>` and `<DeleteMarker>` elements
  - Shows `IsLatest` flag for each version

### 3. Router (router.ts)

**Bucket-Level Operations**:
- `PUT /bucket?versioning` - Enable or suspend versioning
- `GET /bucket?versioning` - Get versioning status  
- `GET /bucket?versions` - List all object versions

**Object-Level Operations**:
- `PUT /bucket/key` - Automatically creates new version if enabled
  - Returns `x-amz-version-id` header when versioning enabled
- `GET /bucket/key?versionId=X` - Retrieve specific version
  - Returns `x-amz-version-id` header
- `DELETE /bucket/key` - Creates delete marker if versioning enabled
  - Returns `x-amz-version-id` and `x-amz-delete-marker` headers
- `DELETE /bucket/key?versionId=X` - Permanently delete specific version
- `HEAD /bucket/key?versionId=X` - Get metadata for specific version

## Implementation Details

### Versioning States

**Suspended** (default):
- New uploads don't create versions
- Objects behave like non-versioned buckets
- Existing versions remain accessible

**Enabled**:
- Every PUT creates a new version with unique version ID
- DELETE creates a delete marker instead of removing the object
- All versions remain accessible via version ID

### Version Storage

- Versions stored in `data/buckets/{bucket}/versions/{key}/{versionId}`
- Separate from non-versioned objects for clean separation
- Metadata tracked in SQLite for fast queries

### Delete Markers

- Special version that marks object as deleted
- Has `is_delete_marker` flag in database
- No physical file on disk (0 bytes)
- Appears as latest version when created
- Can be permanently deleted to "undelete" object

### Backward Compatibility

- Maintains `objects` table for non-versioned access
- Seamless transition when enabling/disabling versioning
- Existing objects continue to work when versioning enabled

## Testing

Two comprehensive test scripts are provided:

### 1. TypeScript Test (test-versioning.ts)
```bash
bun test-versioning.ts
```

Tests all versioning functionality:
- Enable/suspend versioning
- Upload multiple versions
- Retrieve specific versions
- Create and remove delete markers
- Permanently delete versions
- List all versions

### 2. Shell Script Test (test-versioning.sh)
```bash
./test-versioning.sh
```

Quick validation of core versioning features using curl.

## S3 Compatibility

This implementation is fully compatible with:
- AWS CLI (`aws s3api`)
- AWS SDKs (JavaScript, Python, Go, etc.)
- S3-compatible tools (s3cmd, rclone, etc.)

### AWS CLI Examples

```bash
# Enable versioning
aws s3api put-bucket-versioning \
  --bucket my-bucket \
  --versioning-configuration Status=Enabled \
  --endpoint-url http://localhost:9000

# Check versioning status
aws s3api get-bucket-versioning \
  --bucket my-bucket \
  --endpoint-url http://localhost:9000

# List versions
aws s3api list-object-versions \
  --bucket my-bucket \
  --endpoint-url http://localhost:9000

# Get specific version
aws s3api get-object \
  --bucket my-bucket \
  --key myfile.txt \
  --version-id <version-id> \
  output.txt \
  --endpoint-url http://localhost:9000

# Delete specific version permanently
aws s3api delete-object \
  --bucket my-bucket \
  --key myfile.txt \
  --version-id <version-id> \
  --endpoint-url http://localhost:9000
```

## Versioning Behavior

### When Versioning is Enabled:

1. **PUT Object**: Creates new version, returns version ID
2. **GET Object**: Returns latest non-delete-marker version
3. **DELETE Object**: Creates delete marker, object appears deleted
4. **GET with versionId**: Returns that specific version
5. **DELETE with versionId**: Permanently removes that version

### When Versioning is Suspended:

1. **PUT Object**: Overwrites existing object (no version ID)
2. **GET Object**: Returns current object
3. **DELETE Object**: Permanently deletes object
4. **Existing versions**: Still accessible by version ID

### Version IDs:

- 64-character hexadecimal SHA-256 hash
- Unique per version
- Required to access non-latest versions
- Returned in `x-amz-version-id` header

## Use Cases

✅ **Data Protection**: Recover from accidental deletions
✅ **Audit Trail**: Track all changes to objects
✅ **Compliance**: Meet regulatory requirements for data retention
✅ **Rollback**: Revert to previous versions easily
✅ **Parallel Workflows**: Different versions for different purposes

## Performance Considerations

- Minimal overhead for version tracking
- SQLite indexes for fast version lookups
- File system storage for version data
- Only latest version affects regular operations
- Version listing is paginated (maxKeys=1000)

## Error Handling

Proper error responses for:
- `NoSuchKey` - Object or version doesn't exist
- `NoSuchVersion` - Specific version not found
- `MalformedXML` - Invalid versioning configuration

## Storage Impact

- Each version consumes disk space (full copy)
- Delete markers consume minimal space (metadata only)
- Old versions persist until explicitly deleted
- Consider lifecycle policies for cleanup (future feature)

## Next Steps

To use with existing S3 tools:
```bash
# With AWS CLI
aws configure set aws_access_key_id minioadmin
aws configure set aws_secret_access_key minioadmin
aws configure set default.s3.signature_version s3v4

# Enable versioning
aws s3api put-bucket-versioning \
  --bucket my-bucket \
  --versioning-configuration Status=Enabled \
  --endpoint-url http://localhost:9000

# Upload multiple versions
aws s3 cp file1.txt s3://my-bucket/file.txt --endpoint-url http://localhost:9000
aws s3 cp file2.txt s3://my-bucket/file.txt --endpoint-url http://localhost:9000

# List all versions
aws s3api list-object-versions \
  --bucket my-bucket \
  --endpoint-url http://localhost:9000
```

## Differences from Standard S3

✅ **Compatible**: Version IDs, delete markers, enable/suspend
✅ **Compatible**: List versions, get/delete specific versions
✅ **Compatible**: All headers and XML formats
⚠️ **Not Implemented**: MFA Delete (requires authentication extension)
⚠️ **Not Implemented**: Lifecycle policies (future feature)

This implementation provides production-ready S3-compatible versioning! 🎉
