'use strict';

const mongoose = require('mongoose');
const config = require('./config');

function cosmosConnectionUri() {
  const { mongodbkey, mongodbname } = config;
  if (!mongodbkey || !mongodbname) {
    throw new Error('Mongo secrets missing in env vars');
  }
  const pwd = encodeURIComponent(mongodbkey);
  const host = `${mongodbname}.mongo.cosmos.azure.com`;
  const database = config.NODE_ENV === 'production' ? 'admin' : 'test';
  return `mongodb://${mongodbname}:${pwd}@${host}:10255/${database}?ssl=true&retrywrites=false&appName=@${mongodbname}@`;
}

const localUri = process.env.NODE_ENV === 'local' ? process.env.MONGODB_URI : undefined;
mongoose.connect(localUri || cosmosConnectionUri());

module.exports = mongoose;