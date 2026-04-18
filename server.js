const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const routes = require('./routes');
app.use('/api', routes);

app.get('/', (req, res) => {
  res.send('Mahzaa Returns Backend is running');
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});