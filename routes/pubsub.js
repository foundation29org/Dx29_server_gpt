const express = require('express');
const router = express.Router();
const pubsubService = require('../services/pubsubService');
const insights = require('../services/insights');

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Endpoint para negociación - generar token de acceso para cliente
router.post('/negotiate', async (req, res) => {
  try {
    const userId = req.body.myuuid;
    
    if (!userId) {
      return res.status(400).json({
        error: 'myuuid is required'
      });
    }

    // UUID canónico (8-4-4-4-12): antes valían 36 guiones
    if (typeof userId !== 'string' || !CANONICAL_UUID.test(userId)) {
      return res.status(400).json({
        error: 'Invalid UUID format'
      });
    }

    const token = await pubsubService.getClientAccessToken(userId);
    
    res.json({
      url: token.url,
      accessToken: token.token,
      userId: userId,
      hubName: 'diagnose'
    });

  } catch (error) {
    insights.error({
      message: 'Error generating PubSub token',
      error: error.message,
      userId: req.body.myuuid,
      endpoint: '/pubsub/negotiate'
    });
    
    res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to generate access token'
    });
  }
});

module.exports = router; 