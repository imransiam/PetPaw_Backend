const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 5000;

const ALLOWED_CATEGORIES = new Set(['pets', 'food', 'accessories', 'care-products']);
const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'https://pawmart-imran.web.app',
  'https://pawmart-imran.firebaseapp.com',
  'https://gamehub-24c71.web.app',
  'https://gamehub-24c71.firebaseapp.com',
];

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean)
  : DEFAULT_ALLOWED_ORIGINS;

if (!getApps().length) {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    initializeApp({
      credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    });
  } else {
    initializeApp({
      projectId: process.env.FIREBASE_PROJECT_ID || 'gamehub-24c71',
    });
  }
}

app.set('trust proxy', 1);
app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);
app.use(express.json({ limit: '100kb' }));
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
  })
);

const uri =
  process.env.MONGODB_URI ||
  `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.szs3oxm.mongodb.net/?appName=Cluster0`;

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

let connectPromise;
async function getCollections() {
  if (!connectPromise) {
    connectPromise = client.connect().catch((err) => {
      connectPromise = null;
      throw err;
    });
  }
  await connectPromise;
  const database = client.db('petservices');
  return {
    servicesCollection: database.collection('services'),
    ordersCollection: database.collection('orders'),
  };
}

async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: missing token' });
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: empty token' });
  }

  try {
    const decoded = await getAuth().verifyIdToken(token);
    if (!decoded.email) {
      return res.status(403).json({ error: 'Forbidden: verified email required' });
    }
    req.user = {
      uid: decoded.uid,
      email: decoded.email,
      name: typeof decoded.name === 'string' ? decoded.name : '',
    };
    return next();
  } catch {
    return res.status(401).json({ error: 'Unauthorized: invalid or expired token' });
  }
}

function isValidHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeString(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function parseListingPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Invalid request body' };
  }

  const name = sanitizeString(body.name, 120);
  const category = sanitizeString(body.category, 40);
  const location = sanitizeString(body.location, 120);
  const description = sanitizeString(body.description, 2000);
  const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
  const date = sanitizeString(body.date, 40);

  if (!name || !location || !description || !date) {
    return { error: 'Name, location, description, and date are required' };
  }
  if (!ALLOWED_CATEGORIES.has(category)) {
    return { error: 'Invalid category' };
  }
  if (!isValidHttpUrl(imageUrl)) {
    return { error: 'Image URL must be a valid http or https URL' };
  }

  let price = 0;
  if (category !== 'pets') {
    const parsedPrice = Number(body.price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0 || parsedPrice > 1000000) {
      return { error: 'Price must be a valid number between 0 and 1,000,000' };
    }
    price = Math.round(parsedPrice * 100) / 100;
  }

  return {
    data: { name, category, price, location, description, imageUrl, date },
  };
}

app.get('/', (req, res) => {
  res.send('Paw Mart server is running');
});

// Public catalog endpoints
app.get('/services', async (req, res, next) => {
  try {
    const { category } = req.query;
    const query = {};

    if (category !== undefined && category !== '') {
      if (typeof category !== 'string' || !/^[a-z0-9-]+$/i.test(category)) {
        return res.status(400).json({ error: 'Invalid category parameter' });
      }
      query.category = category;
    }

    const { servicesCollection } = await getCollections();
    const result = await servicesCollection
      .find(query, { projection: { email: 0, ownerUid: 0 } })
      .toArray();
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

app.get('/services/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid listing ID' });
    }

    const { servicesCollection } = await getCollections();
    const service = await servicesCollection.findOne({ _id: new ObjectId(id) });
    if (!service) {
      return res.status(404).json({ error: 'Listing not found' });
    }
    return res.json(service);
  } catch (err) {
    return next(err);
  }
});

// Authenticated listing management endpoints
app.post('/services', verifyToken, async (req, res, next) => {
  try {
    const { error, data } = parseListingPayload(req.body);
    if (error) {
      return res.status(400).json({ error });
    }

    const { servicesCollection } = await getCollections();
    const document = {
      ...data,
      email: req.user.email,
      ownerUid: req.user.uid,
      CreatedAt: new Date(),
    };
    const result = await servicesCollection.insertOne(document);
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
});

app.get('/myservices', verifyToken, async (req, res, next) => {
  try {
    const { servicesCollection } = await getCollections();
    const result = await servicesCollection.find({ email: req.user.email }).toArray();
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

app.put('/updateListing/:id', verifyToken, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid listing ID' });
    }

    const { error, data } = parseListingPayload(req.body);
    if (error) {
      return res.status(400).json({ error });
    }

    const { servicesCollection } = await getCollections();
    const query = { _id: new ObjectId(id) };
    const existing = await servicesCollection.findOne(query);
    if (!existing) {
      return res.status(404).json({ error: 'Listing not found' });
    }
    if (existing.email !== req.user.email) {
      return res.status(403).json({ error: 'Forbidden: you do not own this listing' });
    }

    const result = await servicesCollection.updateOne(query, {
      $set: {
        ...data,
        UpdatedAt: new Date(),
      },
    });
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

app.delete('/deleteListing/:id', verifyToken, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid listing ID' });
    }

    const { servicesCollection } = await getCollections();
    const query = { _id: new ObjectId(id) };
    const existing = await servicesCollection.findOne(query);
    if (!existing) {
      return res.status(404).json({ error: 'Listing not found' });
    }
    if (existing.email !== req.user.email) {
      return res.status(403).json({ error: 'Forbidden: you do not own this listing' });
    }

    const result = await servicesCollection.deleteOne(query);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

// Authenticated order endpoints
app.post('/orders', verifyToken, async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    const productId = sanitizeString(body.productId, 64);
    if (!ObjectId.isValid(productId)) {
      return res.status(400).json({ error: 'Invalid product ID' });
    }

    const quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      return res.status(400).json({ error: 'Quantity must be a whole number between 1 and 100' });
    }

    const phone = sanitizeString(body.phone, 30);
    const address = sanitizeString(body.address, 300);
    const note = sanitizeString(body.note || '', 500);
    if (!phone || !address) {
      return res.status(400).json({ error: 'Phone number and delivery address are required' });
    }

    const { servicesCollection, ordersCollection } = await getCollections();
    const product = await servicesCollection.findOne({ _id: new ObjectId(productId) });
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const orderDoc = {
      buyerName: req.user.name || sanitizeString(body.buyerName || '', 120),
      productName: product.name,
      price: Number(product.price) || 0,
      quantity,
      address,
      note,
      phone,
      OrderedAt: new Date(),
      productId: product._id.toString(),
      email: req.user.email,
      userUid: req.user.uid,
    };

    const result = await ordersCollection.insertOne(orderDoc);
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
});

app.get('/orders', verifyToken, async (req, res, next) => {
  try {
    const { ordersCollection } = await getCollections();
    const result = await ordersCollection
      .find({ email: req.user.email })
      .sort({ OrderedAt: -1 })
      .toArray();
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed by CORS' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON body' });
  }
  console.error('Server error:', err && err.message ? err.message : err);
  return res.status(500).json({ error: 'Internal server error' });
});

if (require.main === module) {
  app.listen(port, () => {
    console.log(`Server is running on port: ${port}`);
  });
}

module.exports = app;
