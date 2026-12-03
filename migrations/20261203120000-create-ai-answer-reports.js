'use strict';

/**
 * Learner reports on AI Guru answers ("Report this answer").
 *
 * Google Play requires apps with AI-generated content to let users flag
 * offensive or wrong output without leaving the app. Each row keeps a copy of
 * the question and the answer exactly as the learner saw them, because live
 * chat answers have no stable message id on the client, and the record must
 * survive the learner deleting the conversation.
 */
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('ai_answer_reports', {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: Sequelize.INTEGER,
      },
      user_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      conversation_id: {
        // lms-rag conversation uuid, when the chat was saved; null otherwise.
        type: Sequelize.STRING(64),
        allowNull: true,
      },
      source: {
        // 'chat' | 'voice' | 'search'
        type: Sequelize.STRING(16),
        allowNull: false,
        defaultValue: 'chat',
      },
      reason: {
        // 'offensive' | 'incorrect' | 'unsafe' | 'other'
        type: Sequelize.STRING(32),
        allowNull: false,
      },
      question: {
        type: Sequelize.TEXT,
        allowNull: false,
      },
      answer: {
        type: Sequelize.TEXT,
        allowNull: false,
      },
      note: {
        type: Sequelize.TEXT,
        allowNull: true,
      },
      status: {
        // 'open' | 'reviewed'
        type: Sequelize.STRING(16),
        allowNull: false,
        defaultValue: 'open',
      },
      created_at: {
        allowNull: false,
        type: Sequelize.DATE,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
      updated_at: {
        allowNull: false,
        type: Sequelize.DATE,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
    });
    await queryInterface.addIndex('ai_answer_reports', ['status', 'created_at'], {
      name: 'ai_answer_reports_status_created_idx',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('ai_answer_reports');
  },
};
