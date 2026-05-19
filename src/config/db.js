const mongoose = require('mongoose');
require("dotenv").config()

async function connectDb(mongoUri) {
  if (!mongoUri) throw new Error('MONGO_URI is required');
  mongoose.set('strictQuery', true);
  await mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  });
  console.log("db connected")
}

module.exports = { connectDb };

