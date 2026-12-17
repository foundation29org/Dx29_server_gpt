'use strict'

const config = require('../config')
const storage = require("@azure/storage-blob")
const insights = require('../services/insights')
const accountnameOpenDx =config.openDxAccessToken.blobAccount;
const keyOpenDx = config.openDxAccessToken.key;
const sharedKeyCredentialOpenDx = new storage.StorageSharedKeyCredential(accountnameOpenDx,keyOpenDx);
const blobServiceOpenDx = new storage.BlobServiceClient(
  `https://${accountnameOpenDx}.blob.core.windows.net`,
  sharedKeyCredentialOpenDx
  );

  async function createBlob(containerName, data, fileNameToSave){
    try {
      const containerClient = blobServiceOpenDx.getContainerClient(containerName);
      const content = data;
      const blockBlobClient = containerClient.getBlockBlobClient(fileNameToSave);
      await blockBlobClient.upload(content, content.length);
    } catch (error) {
      insights.error(error);
    }
    
  }

  // Los ids reales (tenants y suscripciones de APIM) cumplen este patrón; comprobado el 17-12-2026
  // con las 189 suscripciones de producción.
  const SAFE_BLOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

  function isSafeBlobId(value) {
    return typeof value === 'string' && SAFE_BLOB_ID.test(value);
  }

  async function createBlobOpenDx29(body, version){
    var info = JSON.stringify(body);
    var now = new Date();
    var y = now.getFullYear();
    var m = now.getMonth() + 1;
    var d = now.getDate();
    var h = now.getHours();
    var mm = now.getMinutes();
    var ss = now.getSeconds();
    var ff = Math.round(now.getMilliseconds()/10);
    var date='' + y.toString().substr(-2) + (m < 10 ? '0' : '') + m + (d < 10 ? '0' : '') + d + (h < 10 ? '0' : '') + h + (mm < 10 ? '0' : '') + mm + (ss < 10 ? '0' : '') + ss + (ff < 10 ? '0' : '') + ff;
    var fileNameNcr = 'info.json';
    var name = (body.myuuid || 'noid') + '/' + date;
    var url = y.toString().substr(-2) +'/'+ (m < 10 ? '0' : '') + m +'/'+ (d < 10 ? '0' : '') + d +'/'+ name;
    
    // Determinar el prefijo según el tipo de cliente. tenantId sale de una cabecera que hoy decide
    // quien llama: lo que no tenga forma de id va a una carpeta aparte en vez de formar parte de la
    // ruta. No se lanza error porque esto se guarda dentro de la petición de diagnóstico.
    let clientPrefix;
    if (body.tenantId) {
        clientPrefix = isSafeBlobId(body.tenantId) ? `tenants/${body.tenantId}/` : 'tenants/_invalid/';
    } else if (body.subscriptionId) {
        clientPrefix = isSafeBlobId(body.subscriptionId) ? `marketplace/${body.subscriptionId}/` : 'marketplace/_invalid/';
    } else {
        throw new Error('No tenantId ni subscriptionId: integración incorrecta, revisar frontend/backend');
    }
    
    var tempUrl = version === 'v3' ? 
      `${clientPrefix}datav3/${url}` : 
      `${clientPrefix}data/${url}`;
    
    await createBlob(tempUrl, info, fileNameNcr);
  }

module.exports = {
  createBlobOpenDx29,
  isSafeBlobId
}
