const jwt = require('jsonwebtoken');

function signToken({ userId, username }, jwtSecret) {
  return jwt.sign({ sub: userId, username }, jwtSecret, { expiresIn: '7d' });
}

function verifyToken(token, jwtSecret) {
  return jwt.verify(token, jwtSecret);
}

module.exports = { signToken, verifyToken };

