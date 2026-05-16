const express = require('express');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const dotenv = require('dotenv');
const connectDB = require('./config/db');
const serverRoutes = require('./routes/serverRoutes');
const { fetchAndCacheServers } = require('./controllers/serverController');

dotenv.config();

// Connect to database
connectDB();

const app = express();

// Rate limiting — 100 requests per 15 minutes per IP
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests, please try again later.' },
});

// Middleware
app.use(compression());
app.use(helmet());
app.use(cors({
  origin: '*', // Allow all origins for mobile apps (can't restrict by domain)
  methods: ['GET'],
  allowedHeaders: ['Content-Type', 'X-API-Key'],
}));
app.use(express.json());
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Apply rate limiting to API routes
app.use('/api/', apiLimiter);

// Routes
app.use('/api/v1/servers', serverRoutes);

app.get('/', (req, res) => {
  res.send('<h1>Arion VPN API is Live 🚀</h1><p>Use <b>/api/v1/servers</b> to get the server list.</p>');
});

// Health check
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'success', message: 'API is running' });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
  
  // ── PRE-WARM CACHE on startup ──
  // This ensures the very first user request gets instant data,
  // especially important after Render cold starts
  console.log('[Startup] Pre-warming server cache...');
  await fetchAndCacheServers();
  console.log('[Startup] Cache is hot and ready! 🔥');
});
