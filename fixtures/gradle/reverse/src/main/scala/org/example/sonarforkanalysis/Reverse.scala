package org.example.sonarforkanalysis

class Reverse:
  def reverse(str: String): String =
    // Deliberate: an unused variable for Sonar to report.
    val length = str.length
    if str.isEmpty then "" else reverse(str.tail) + str.head
