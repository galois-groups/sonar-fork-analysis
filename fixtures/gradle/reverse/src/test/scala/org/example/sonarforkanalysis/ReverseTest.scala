package org.example.sonarforkanalysis

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.CsvSource

class ReverseTest:
  private val reverse = Reverse()

  @ParameterizedTest
  @CsvSource(Array("abc, cba", "a, a", "'', ''"))
  def reverse(str: String, expected: String): Unit =
    assertEquals(expected, reverse.reverse(str))
