'use strict';
const { Model } = require('sequelize');

/** A learner's report on an AI Guru answer (see the create-ai-answer-reports migration). */
module.exports = (sequelize, DataTypes) => {
  class AiAnswerReport extends Model {}

  AiAnswerReport.init({
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true,
    },
    userId: {
      type: DataTypes.INTEGER,
      field: 'user_id',
      allowNull: false,
      references: { model: 'users', key: 'id' },
    },
    conversationId: {
      type: DataTypes.STRING(64),
      field: 'conversation_id',
      allowNull: true,
    },
    source: {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: 'chat',
    },
    reason: {
      type: DataTypes.STRING(32),
      allowNull: false,
    },
    question: {
      type: DataTypes.TEXT,
      allowNull: false,
    },
    answer: {
      type: DataTypes.TEXT,
      allowNull: false,
    },
    note: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    status: {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: 'open',
    },
  }, {
    sequelize,
    modelName: 'AiAnswerReport',
    tableName: 'ai_answer_reports',
    underscored: true,
  });

  return AiAnswerReport;
};
