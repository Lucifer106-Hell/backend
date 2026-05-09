const express = require('express');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const morgan = require('morgan');
const dotenv = require('dotenv');
const connectDB = require('./config/db');
const serverRoutes = require('./routes/serverRoutes');

dotenv.config();

// Connect to database
connectDB();

const app = express();

// Middleware
app.use(compression());
app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(morgan('dev'));

// Routes
app.use('/api/v1/servers', serverRoutes);

app.get('/', (req, res) => {
  res.send('<h1>Antigravity VPN API is Live 🚀</h1><p>Use <b>/api/v1/servers</b> to get the server list.</p>');
});

// Health check
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'success', message: 'API is running' });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
});
