'use strict';

const { BlobServiceClient, StorageSharedKeyCredential } = require('@azure/storage-blob');
const config = require('../config');

function createBlobServiceClient() {
  const localConnection = process.env.NODE_ENV === 'local'
    ? process.env.AZURE_STORAGE_CONNECTION_STRING
    : undefined;
  if (localConnection) {
    return BlobServiceClient.fromConnectionString(localConnection);
  }

  const { blobAccount, key } = config.openDxAccessToken;
  const credential = new StorageSharedKeyCredential(blobAccount, key);
  return new BlobServiceClient(`https://${blobAccount}.blob.core.windows.net`, credential);
}

module.exports = { createBlobServiceClient };
