export function listBucketsXML(buckets: string[]): string {
  const bucketElements = buckets
    .map(
      (name) => `
    <Bucket>
      <Name>${name}</Name>
      <CreationDate>${new Date().toISOString()}</CreationDate>
    </Bucket>
  `
    )
    .join("")

  return `<?xml version="1.0"?>
<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Owner>
    <ID>minioadmin</ID>
    <DisplayName>minioadmin</DisplayName>
  </Owner>
  <Buckets>${bucketElements}</Buckets>
</ListAllMyBucketsResult>`
}

export function listObjectsXML(
  bucket: string,
  objects: any[],
  prefix?: string
): string {
  const contents = objects
    .map(
      (obj) => `
    <Contents>
      <Key>${obj.key}</Key>
      <LastModified>${obj.last_modified}</LastModified>
      <ETag>"${obj.etag}"</ETag>
      <Size>${obj.size}</Size>
      <StorageClass>STANDARD</StorageClass>
    </Contents>
  `
    )
    .join("")

  return `<?xml version="1.0"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${bucket}</Name>
  <Prefix>${prefix || ""}</Prefix>
  <MaxKeys>1000</MaxKeys>
  <IsTruncated>false</IsTruncated>
  ${contents}
</ListBucketResult>`
}

export function errorXML(code: string, message: string): string {
  return `<?xml version="1.0"?>
<Error>
  <Code>${code}</Code>
  <Message>${message}</Message>
</Error>`
}

export function initiateMultipartUploadXML(
  bucket: string,
  key: string,
  uploadId: string
): string {
  return `<?xml version="1.0"?>
<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>${bucket}</Bucket>
  <Key>${key}</Key>
  <UploadId>${uploadId}</UploadId>
</InitiateMultipartUploadResult>`
}

export function completeMultipartUploadXML(
  bucket: string,
  key: string,
  etag: string,
  location: string
): string {
  return `<?xml version="1.0"?>
<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Location>${location}</Location>
  <Bucket>${bucket}</Bucket>
  <Key>${key}</Key>
  <ETag>"${etag}"</ETag>
</CompleteMultipartUploadResult>`
}

export function listPartsXML(
  bucket: string,
  key: string,
  uploadId: string,
  parts: any[]
): string {
  const partElements = parts
    .map(
      (part) => `
    <Part>
      <PartNumber>${part.part_number}</PartNumber>
      <LastModified>${part.last_modified}</LastModified>
      <ETag>"${part.etag}"</ETag>
      <Size>${part.size}</Size>
    </Part>
  `
    )
    .join("")

  return `<?xml version="1.0"?>
<ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>${bucket}</Bucket>
  <Key>${key}</Key>
  <UploadId>${uploadId}</UploadId>
  <StorageClass>STANDARD</StorageClass>
  <PartNumberMarker>0</PartNumberMarker>
  <NextPartNumberMarker>${parts.length}</NextPartNumberMarker>
  <MaxParts>1000</MaxParts>
  <IsTruncated>false</IsTruncated>
  ${partElements}
</ListPartsResult>`
}

export function listMultipartUploadsXML(
  bucket: string,
  uploads: any[],
  prefix?: string
): string {
  const uploadElements = uploads
    .map(
      (upload) => `
    <Upload>
      <Key>${upload.key}</Key>
      <UploadId>${upload.upload_id}</UploadId>
      <Initiator>
        <ID>minioadmin</ID>
        <DisplayName>minioadmin</DisplayName>
      </Initiator>
      <Owner>
        <ID>minioadmin</ID>
        <DisplayName>minioadmin</DisplayName>
      </Owner>
      <StorageClass>STANDARD</StorageClass>
      <Initiated>${upload.initiated}</Initiated>
    </Upload>
  `
    )
    .join("")

  return `<?xml version="1.0"?>
<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>${bucket}</Bucket>
  <KeyMarker></KeyMarker>
  <UploadIdMarker></UploadIdMarker>
  <NextKeyMarker></NextKeyMarker>
  <NextUploadIdMarker></NextUploadIdMarker>
  <MaxUploads>1000</MaxUploads>
  <IsTruncated>false</IsTruncated>
  ${prefix ? `<Prefix>${prefix}</Prefix>` : ""}
  ${uploadElements}
</ListMultipartUploadsResult>`
}

export function bucketVersioningXML(status: string): string {
  return `<?xml version="1.0"?>
<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Status>${status}</Status>
</VersioningConfiguration>`
}

export function listObjectVersionsXML(
  bucket: string,
  versions: any[],
  prefix?: string
): string {
  const versionElements = versions
    .map((version) => {
      if (version.is_delete_marker) {
        return `
    <DeleteMarker>
      <Key>${version.key}</Key>
      <VersionId>${version.version_id}</VersionId>
      <IsLatest>${version.is_latest ? "true" : "false"}</IsLatest>
      <LastModified>${version.last_modified}</LastModified>
      <Owner>
        <ID>minioadmin</ID>
        <DisplayName>minioadmin</DisplayName>
      </Owner>
    </DeleteMarker>`
      } else {
        return `
    <Version>
      <Key>${version.key}</Key>
      <VersionId>${version.version_id}</VersionId>
      <IsLatest>${version.is_latest ? "true" : "false"}</IsLatest>
      <LastModified>${version.last_modified}</LastModified>
      <ETag>"${version.etag}"</ETag>
      <Size>${version.size}</Size>
      <StorageClass>STANDARD</StorageClass>
      <Owner>
        <ID>minioadmin</ID>
        <DisplayName>minioadmin</DisplayName>
      </Owner>
    </Version>`
      }
    })
    .join("")

  return `<?xml version="1.0"?>
<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${bucket}</Name>
  <Prefix>${prefix || ""}</Prefix>
  <KeyMarker></KeyMarker>
  <VersionIdMarker></VersionIdMarker>
  <MaxKeys>1000</MaxKeys>
  <IsTruncated>false</IsTruncated>
  ${versionElements}
</ListVersionsResult>`
}
